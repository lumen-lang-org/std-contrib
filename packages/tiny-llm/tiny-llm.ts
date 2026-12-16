// tiny-llm: a small Llama-style language model, written in Lumen.
//
// This file is meant to be read from top to bottom. It is a whole language
// model, from the bytes on disk to the words on screen, and each part
// explains what it does and why before the code that does it.
//
// Running it
// ----------
//
//   sh fetch-model.sh                          # 1 MB of weights
//   lumen compile --release-fast examples/llm.ts
//   ./llm "Once upon a time" 200
//   (arguments: prompt, token count, temperature, model file, tokenizer file)
//
// The big picture
// ---------------
//
// A language model does one thing: given the tokens so far, it scores every
// token in its vocabulary by how likely that token is to come next. To write a
// story we ask it again and again, each time appending the token it picked.
//
// A token is a number standing for a piece of text: a word, part of a word,
// or a single character. The tokenizer (the "text and tokens" section) turns
// text into tokens and back.
//
// Inside, the model keeps one vector of numbers per position, called the
// residual stream. It starts as the token's embedding, a row looked up in a
// table. Then it passes through a stack of identical layers. Each layer reads
// the vector, works something out, and adds its result back on:
//
//   vector = vector + attention(normalize(vector))     look at earlier tokens
//   vector = vector + feedForward(normalize(vector))   think about this one
//
// After the last layer, one more matrix multiply turns the vector into one
// score (a "logit") per vocabulary token. The sampler picks the next token
// from those scores.
//
// That is the whole architecture. Everything below is one of those steps.
//
// The model file
// --------------
//
// The checkpoint uses the llama2.c format: a header of seven 32-bit integers,
// then every weight matrix as 32-bit floats, one after another, in a fixed
// order. There are no names or tags in the file; the order is the format.
//
// Writing for immutable arrays
// ----------------------------
//
// Lumen arrays are immutable: there is no `vector[index] = value`. So nothing
// here updates a vector in place. Every step builds its result by appending:
//
//   result = [...result, value];
//
// The compiler recognizes that pattern on a local variable and turns it into
// an append on a growable list, so it costs what a push would. The key/value
// cache works the same way: one flat list per run, appended to once per layer
// per token.

// ===========================================================================
// The shapes of the model
// ===========================================================================

// The sizes that describe one model. They come from the file's header; see
// readConfig.
export type Config = {
  // The length of the residual stream vector. Every token is represented by
  // this many numbers between layers.
  modelWidth: int;

  // The width of the feed-forward layer's inner vector. It is wider than the
  // model (here about 2.7 times): the layer expands, works, then contracts.
  hiddenWidth: int;

  // How many identical layers the vector passes through.
  layerCount: int;

  // Attention is split into several independent "heads", each looking at the
  // earlier tokens in its own way. This is the number of query heads.
  queryHeadCount: int;

  // The number of key/value heads. It can be smaller than queryHeadCount, so
  // that several query heads share one key/value head. That is grouped-query
  // attention: it shrinks the key/value cache without losing much quality.
  keyValueHeadCount: int;

  // How many different tokens the tokenizer knows.
  vocabularySize: int;

  // The longest sequence the model was trained on. Generation stops there.
  maxSequenceLength: int;

  // The length of one head's slice of the vector: modelWidth / queryHeadCount.
  headSize: int;

  // The length of a key (or value) vector for all key/value heads together:
  // keyValueHeadCount * headSize.
  keyValueWidth: int;
};

// Every learned number in the model. Each field is one flat Float32Array that
// holds the matrix for every layer back to back. Layer `layer` of a matrix of
// `rows x columns` starts at `layer * rows * columns`.
//
// A matrix of `rows x columns` turns a vector of length `columns` into one of
// length `rows`.
export type Weights = {
  // vocabularySize x modelWidth. Row `token` is that token's starting vector.
  tokenEmbeddings: Float32Array;

  // layerCount x modelWidth. The learned per-element scale applied after
  // normalizing the vector, before attention.
  attentionNormWeights: Float32Array;

  // layerCount x modelWidth x modelWidth. Turns the vector into a query:
  // "what am I looking for?"
  queryWeights: Float32Array;

  // layerCount x keyValueWidth x modelWidth. Turns the vector into a key:
  // "what do I contain?", which later queries are compared against.
  keyWeights: Float32Array;

  // layerCount x keyValueWidth x modelWidth. Turns the vector into a value:
  // "what do I pass on?", mixed into the result when a query matches its key.
  valueWeights: Float32Array;

  // layerCount x modelWidth x modelWidth. Turns the mixed values from every
  // head back into one vector to add to the residual stream.
  attentionOutputWeights: Float32Array;

  // layerCount x modelWidth. The learned scale applied after normalizing the
  // vector, before the feed-forward layer.
  feedForwardNormWeights: Float32Array;

  // layerCount x hiddenWidth x modelWidth. The feed-forward "gate": decides
  // how much of each hidden element passes through.
  feedForwardGateWeights: Float32Array;

  // layerCount x modelWidth x hiddenWidth. Brings the hidden vector back down
  // to the model's width.
  feedForwardDownWeights: Float32Array;

  // layerCount x hiddenWidth x modelWidth. The feed-forward "up" projection,
  // the values that the gate lets through.
  feedForwardUpWeights: Float32Array;

  // modelWidth. The scale applied after the last layer's normalization.
  finalNormWeights: Float32Array;

  // vocabularySize x modelWidth. Turns the final vector into one score per
  // vocabulary token. Small models often reuse tokenEmbeddings here.
  classifierWeights: Float32Array;
};

// The vocabulary: for each token id, its text and its merge score.
export type Tokenizer = {
  // words[token] is the text of that token.
  words: string[];

  // scores[token] says how early the token was learned. When two pieces of
  // text could merge into a longer token, the higher score merges first.
  scores: number[];

  // The reverse of words: from a piece of text to its token id.
  idsByWord: Map<string, int>;
};

// ===========================================================================
// Loading the model file
// ===========================================================================

// A view of `count` floats in the file, starting at byte `byteOffset`. Nothing
// is copied: the Float32Array reads the bytes where they lie.
export function readFloats(fileBytes: Buffer, byteOffset: int, count: int): Float32Array {
  return new Float32Array(fileBytes, byteOffset, count);
}

// A Float32Array copied into an ordinary number array. The model's working
// vectors are number arrays, so the embedding row is copied out once per
// token.
export function toNumberArray(floats: Float32Array): number[] {
  let result: number[] = [];
  for (let index = 0; index < floats.length; index++) {
    result = [...result, floats[index]];
  }
  return result;
}

// The header is seven little-endian 32-bit integers, 28 bytes:
//
//   byte  0  modelWidth
//   byte  4  hiddenWidth
//   byte  8  layerCount
//   byte 12  queryHeadCount
//   byte 16  keyValueHeadCount
//   byte 20  vocabularySize (negative when the classifier has its own weights)
//   byte 24  maxSequenceLength
//
// The last two fields of Config are not stored; they follow from the others.
export function readConfig(fileBytes: Buffer): Config {
  const modelWidth = fileBytes.readInt32LE(0);
  const queryHeadCount = fileBytes.readInt32LE(12);
  const keyValueHeadCount = fileBytes.readInt32LE(16);
  const signedVocabularySize = fileBytes.readInt32LE(20);
  const headSize = modelWidth / queryHeadCount;
  return {
    modelWidth: modelWidth,
    hiddenWidth: fileBytes.readInt32LE(4),
    layerCount: fileBytes.readInt32LE(8),
    queryHeadCount: queryHeadCount,
    keyValueHeadCount: keyValueHeadCount,
    vocabularySize: signedVocabularySize < 0 ? -signedVocabularySize : signedVocabularySize,
    maxSequenceLength: fileBytes.readInt32LE(24),
    headSize: headSize,
    keyValueWidth: keyValueHeadCount * headSize,
  };
}

// The weights follow the header in a fixed order. We walk through the file
// with a byte offset: read one matrix, then move the offset past it. A float
// is 4 bytes, so a matrix of `count` floats takes `count * 4` bytes.
export function readWeights(fileBytes: Buffer, config: Config): Weights {
  // A positive vocabulary size in the header means the classifier shares the
  // embedding table, so it is not stored a second time.
  const classifierIsShared = fileBytes.readInt32LE(20) > 0;
  const layers = config.layerCount;
  const width = config.modelWidth;
  const hidden = config.hiddenWidth;
  const keyValueWidth = config.keyValueWidth;

  let byteOffset = 28; // just past the header

  const tokenEmbeddings = readFloats(fileBytes, byteOffset, config.vocabularySize * width);
  byteOffset += config.vocabularySize * width * 4;

  const attentionNormWeights = readFloats(fileBytes, byteOffset, layers * width);
  byteOffset += layers * width * 4;

  const queryWeights = readFloats(fileBytes, byteOffset, layers * width * width);
  byteOffset += layers * width * width * 4;

  const keyWeights = readFloats(fileBytes, byteOffset, layers * width * keyValueWidth);
  byteOffset += layers * width * keyValueWidth * 4;

  const valueWeights = readFloats(fileBytes, byteOffset, layers * width * keyValueWidth);
  byteOffset += layers * width * keyValueWidth * 4;

  const attentionOutputWeights = readFloats(fileBytes, byteOffset, layers * width * width);
  byteOffset += layers * width * width * 4;

  const feedForwardNormWeights = readFloats(fileBytes, byteOffset, layers * width);
  byteOffset += layers * width * 4;

  const feedForwardGateWeights = readFloats(fileBytes, byteOffset, layers * hidden * width);
  byteOffset += layers * hidden * width * 4;

  const feedForwardDownWeights = readFloats(fileBytes, byteOffset, layers * width * hidden);
  byteOffset += layers * width * hidden * 4;

  const feedForwardUpWeights = readFloats(fileBytes, byteOffset, layers * hidden * width);
  byteOffset += layers * hidden * width * 4;

  const finalNormWeights = readFloats(fileBytes, byteOffset, width);
  byteOffset += width * 4;

  // Older checkpoints store precomputed tables for the rotary position
  // embedding here. We compute those angles as we go (see rotatePairs), so
  // skip over them.
  byteOffset += config.maxSequenceLength * config.headSize * 4;

  const classifierWeights = classifierIsShared
    ? tokenEmbeddings
    : readFloats(fileBytes, byteOffset, config.vocabularySize * width);

  return {
    tokenEmbeddings: tokenEmbeddings,
    attentionNormWeights: attentionNormWeights,
    queryWeights: queryWeights,
    keyWeights: keyWeights,
    valueWeights: valueWeights,
    attentionOutputWeights: attentionOutputWeights,
    feedForwardNormWeights: feedForwardNormWeights,
    feedForwardGateWeights: feedForwardGateWeights,
    feedForwardDownWeights: feedForwardDownWeights,
    feedForwardUpWeights: feedForwardUpWeights,
    finalNormWeights: finalNormWeights,
    classifierWeights: classifierWeights,
  };
}

// The tokenizer file starts with one 32-bit integer (the longest token's
// length, which we do not need). Then, for each token in order:
//
//   float32  score
//   int32    byte length of the text
//   bytes    the text, UTF-8
//
// The token's id is its position in the file.
export function readTokenizer(path: string, vocabularySize: int): Tokenizer {
  const fileBytes = Buffer.from(fs.readFileSync(path));
  let words: string[] = [];
  let scores: number[] = [];
  const idsByWord = new Map<string, int>();
  let byteOffset = 4; // skip the longest-token length
  for (let tokenId = 0; tokenId < vocabularySize; tokenId++) {
    const score = fileBytes.readFloatLE(byteOffset);
    const textLength = fileBytes.readInt32LE(byteOffset + 4);
    const textStart = byteOffset + 8;
    const word = fileBytes.slice(textStart, textStart + textLength).toString("utf8");
    byteOffset = textStart + textLength;
    words = [...words, word];
    scores = [...scores, score];
    idsByWord.set(word, tokenId);
  }
  return { words: words, scores: scores, idsByWord: idsByWord };
}

// ===========================================================================
// The building blocks
// ===========================================================================

// Matrix times vector: the operation that does almost all of the work.
//
// The matrix is `rows x columns`, stored row after row, starting at
// `matrixStart` in the weights array. Each output element is the dot product
// of one matrix row with the input vector:
//
//   result[row] = sum over column of matrix[row][column] * vector[column]
//
// The rows do not depend on each other, so Worker.map hands them out to every
// core. LUMEN_THREADS=1 keeps them on one.
//
// Math.dot multiplies in single precision with vector instructions and adds
// in whatever order is fastest. That is why the vector is converted to a
// Float32Array first: both sides of the dot product are then floats.
export function multiplyMatrixByVector(
  vector: number[],
  matrix: Float32Array,
  matrixStart: int,
  columns: int,
  rows: int,
): number[] {
  const vectorAsFloats = Float32Array.from(vector);
  return Worker.map(rows, (row: int) => {
    const rowStart = matrixStart + row * columns;
    return Math.dot(matrix.subarray(rowStart, rowStart + columns), vectorAsFloats);
  });
}

// RMS normalization: scale the vector so that its root-mean-square is 1, then
// multiply each element by a learned weight.
//
// Without it, the residual stream would keep growing as every layer adds to
// it, and the layers would see wildly different magnitudes. The 1e-5 keeps
// the division safe when the vector is all zeros.
export function rmsNormalize(vector: number[], weights: Float32Array, weightsStart: int): number[] {
  let sumOfSquares = 0.0;
  for (const value of vector) {
    sumOfSquares += value * value;
  }
  const scale = 1.0 / Math.sqrt(sumOfSquares / vector.length + 1e-5);
  let result: number[] = [];
  for (let index = 0; index < vector.length; index++) {
    result = [...result, weights[weightsStart + index] * vector[index] * scale];
  }
  return result;
}

// Elementwise sum of two vectors of the same length. This is the "add back
// on" of the residual stream.
export function addVectors(first: number[], second: number[]): number[] {
  let result: number[] = [];
  for (let index = 0; index < first.length; index++) {
    result = [...result, first[index] + second[index]];
  }
  return result;
}

// Rotary position embedding (RoPE): how the model knows where a token is.
//
// Attention compares a query with a key by their dot product, which on its
// own ignores position. RoPE fixes that by rotating the vectors before they
// are compared. Take the elements two at a time, as points (x, y) on a plane,
// and rotate each point by an angle:
//
//   angle = position * frequency
//
// When a query at position p meets a key at position q, the rotations cancel
// down to one by (p - q): the dot product then depends on how far apart the
// two tokens are, not on where they sit in the text.
//
// Each pair gets its own frequency. The first pairs of a head turn fast and
// tell neighbours apart; the last turn slowly and keep track of long
// distances. The frequency restarts at the start of every head.
export function rotatePairs(vector: number[], position: int, headSize: int): number[] {
  // A number copy of headSize, so that the division below is done in floating
  // point rather than as integer division.
  const headSizeAsNumber: number = headSize;
  let result: number[] = [];
  for (let pairStart = 0; pairStart < vector.length; pairStart += 2) {
    const placeInHead = pairStart % headSize;
    const frequency = 1.0 / Math.pow(10000.0, placeInHead / headSizeAsNumber);
    const angle = position * frequency;
    const cosine = Math.cos(angle);
    const sine = Math.sin(angle);
    const x = vector[pairStart];
    const y = vector[pairStart + 1];
    result = [...result, x * cosine - y * sine, x * sine + y * cosine];
  }
  return result;
}

// SwiGLU, the feed-forward layer's activation.
//
// `gate` and `up` are two projections of the same input. The gate goes
// through SiLU, silu(x) = x / (1 + e^-x), a smooth curve that is close to 0
// for negative x and close to x for positive x. The result then scales `up`
// element by element, so the gate decides how much of each element passes.
export function swiGlu(gate: number[], up: number[]): number[] {
  let result: number[] = [];
  for (let index = 0; index < gate.length; index++) {
    const silu = gate[index] / (1.0 + Math.exp(-gate[index]));
    result = [...result, silu * up[index]];
  }
  return result;
}

// Attention for every head at one layer: how a token gathers information from
// the tokens before it.
//
// For each head:
//
//   1. Score every earlier position (and this one) by the dot product of this
//      token's query with that position's key, divided by sqrt(headSize) so the
//      scores stay in a reasonable range however wide the head is.
//   2. Turn the scores into weights that are positive and add up to 1
//      (softmax). A position whose key matches the query gets most of the
//      weight.
//   3. Mix the positions' value vectors with those weights.
//
// The heads' results are laid end to end into one vector of modelWidth.
//
// The key and value caches
// ------------------------
//
// The keys and values of earlier tokens never change, so they are computed
// once and kept. Both caches are flat lists. For each position, every layer
// appends its key vector (keyValueWidth long), so the entry for
// (position, layer) starts at:
//
//   (position * layerCount + layer) * keyValueWidth
//
// With grouped-query attention, several query heads read the same key/value
// head: query head `head` reads key/value head `head / headsPerKeyValueHead`.
export function attention(
  config: Config,
  query: number[],
  keyCache: number[],
  valueCache: number[],
  layer: int,
  position: int,
): number[] {
  const headsPerKeyValueHead = config.queryHeadCount / config.keyValueHeadCount;
  const scoreScale = 1.0 / Math.sqrt(config.headSize);
  let result: number[] = [];
  for (let head = 0; head < config.queryHeadCount; head++) {
    const queryStart = head * config.headSize;
    const keyValueHeadStart = (head / headsPerKeyValueHead) * config.headSize;

    // Step 1: one score per position, remembering the largest.
    let scores: number[] = [];
    let largestScore = -1e30;
    for (let earlier = 0; earlier <= position; earlier++) {
      const keyStart = (earlier * config.layerCount + layer) * config.keyValueWidth + keyValueHeadStart;
      let score = 0.0;
      for (let element = 0; element < config.headSize; element++) {
        score += query[queryStart + element] * keyCache[keyStart + element];
      }
      score = score * scoreScale;
      if (score > largestScore) largestScore = score;
      scores = [...scores, score];
    }

    // Step 2: softmax. Subtracting the largest score before exp changes
    // nothing in the result (it cancels in the division) but keeps exp from
    // overflowing.
    let weights: number[] = [];
    let weightTotal = 0.0;
    for (const score of scores) {
      const weight = Math.exp(score - largestScore);
      weightTotal += weight;
      weights = [...weights, weight];
    }

    // Step 3: the weighted mix of the value vectors, one element at a time.
    for (let element = 0; element < config.headSize; element++) {
      let mixed = 0.0;
      for (let earlier = 0; earlier <= position; earlier++) {
        const valueStart = (earlier * config.layerCount + layer) * config.keyValueWidth + keyValueHeadStart;
        mixed += (weights[earlier] / weightTotal) * valueCache[valueStart + element];
      }
      result = [...result, mixed];
    }
  }
  return result;
}

// The position of the largest number in the list.
export function indexOfLargest(numbers: number[]): int {
  let largestIndex = 0;
  for (let index = 1; index < numbers.length; index++) {
    if (numbers[index] > numbers[largestIndex]) largestIndex = index;
  }
  return largestIndex;
}

// Choose the next token from the model's scores.
//
// At temperature 0 the choice is greedy: always the highest-scoring token,
// so the same prompt always gives the same story.
//
// Otherwise the scores become probabilities with softmax(logits / temperature)
// and we draw one at random. A temperature below 1 sharpens the distribution
// toward the likely tokens; above 1 it flattens it and the text gets more
// surprising.
//
// The draw: pick a random point between 0 and the total, then walk along the
// tokens adding up their probabilities until the running sum passes it. A
// token with twice the probability covers twice the length, so it is picked
// twice as often.
export function sampleToken(logits: number[], temperature: number): int {
  if (temperature <= 0.0) return indexOfLargest(logits);
  const largestLogit = logits[indexOfLargest(logits)];
  let probabilities: number[] = [];
  let probabilityTotal = 0.0;
  for (const logit of logits) {
    const probability = Math.exp((logit - largestLogit) / temperature);
    probabilityTotal += probability;
    probabilities = [...probabilities, probability];
  }
  const target = Math.random() * probabilityTotal;
  let runningSum = 0.0;
  for (let token = 0; token < probabilities.length; token++) {
    runningSum += probabilities[token];
    if (target < runningSum) return token;
  }
  return probabilities.length - 1;
}

// ===========================================================================
// Text and tokens
// ===========================================================================

// The token that marks the start of a text. The model was trained with it in
// front of every story, so generation starts from it, and when the model
// produces it again it is starting a new story.
export const BEGINNING_OF_TEXT = 1;

// Characters the vocabulary does not have are spelled out byte by byte. The
// tokens for bytes 0 to 255 come right after the three special tokens
// (<unk>, <s>, </s>), so byte b is token b + 3.
export const FIRST_BYTE_TOKEN = 3;

// Byte-pair encoding: turn text into tokens.
//
// 1. Start with one token per character. A character that is not in the
//    vocabulary becomes one token per UTF-8 byte.
// 2. Look at every pair of neighbouring tokens. If their texts joined
//    together form a token in the vocabulary, that pair could merge.
// 3. Merge the pair whose joined token has the highest score, and repeat
//    until no pair can merge.
//
// The scores record the order the merges were learned in, so this reproduces
// how the tokenizer was trained to cut text up.
//
// The text starts with a space token, as SentencePiece does: in this
// vocabulary words carry their leading space (" upon"), so the first word
// needs one too.
export function encode(tokenizer: Tokenizer, text: string): int[] {
  let tokens: int[] = [];
  if (text.length > 0) tokens = [...tokens, tokenizer.idsByWord.get(" ") ?? 0];

  // Step 1: characters, with byte fallback.
  for (const character of text) {
    const characterToken = tokenizer.idsByWord.get(character);
    if (characterToken != null) {
      tokens = [...tokens, characterToken];
    } else {
      const characterBytes = Buffer.from(character);
      for (let byteIndex = 0; byteIndex < characterBytes.length; byteIndex++) {
        tokens = [...tokens, characterBytes.at(byteIndex) + FIRST_BYTE_TOKEN];
      }
    }
  }

  // Steps 2 and 3: merge the best pair until none is left.
  while (true) {
    let bestScore = -1e10;
    let bestPairStart = -1;
    let bestMergedToken = -1;
    for (let pairStart = 0; pairStart + 1 < tokens.length; pairStart++) {
      const joinedText = tokenizer.words[tokens[pairStart]] + tokenizer.words[tokens[pairStart + 1]];
      const mergedToken = tokenizer.idsByWord.get(joinedText);
      if (mergedToken != null && tokenizer.scores[mergedToken] > bestScore) {
        bestScore = tokenizer.scores[mergedToken];
        bestPairStart = pairStart;
        bestMergedToken = mergedToken;
      }
    }
    if (bestPairStart < 0) break;
    tokens = [
      ...tokens.slice(0, bestPairStart),
      bestMergedToken,
      ...tokens.slice(bestPairStart + 2),
    ];
  }

  return [BEGINNING_OF_TEXT, ...tokens];
}

// The value of one hexadecimal digit, "0" to "F".
function hexDigitValue(digit: string): int {
  return "0123456789ABCDEF".indexOf(digit.toUpperCase());
}

// The text of one token, ready to print.
//
// Two special cases:
//
// - Right after the start token, a leading space is dropped. encode added it
//   so the first word would match the vocabulary; it is not part of the text.
// - Byte tokens are written "<0x41>" in the vocabulary. They stand for that
//   byte, here the letter "A".
export function decode(tokenizer: Tokenizer, previousToken: int, token: int): string {
  let piece = tokenizer.words[token];
  if (previousToken == BEGINNING_OF_TEXT && piece.startsWith(" ")) piece = piece.slice(1);
  if (piece.length == 6 && piece.startsWith("<0x") && piece.endsWith(">")) {
    const byteValue = hexDigitValue(piece.slice(3, 4)) * 16 + hexDigitValue(piece.slice(4, 5));
    return String.fromCharCode(byteValue);
  }
  return piece;
}

// ===========================================================================
// Generating text
// ===========================================================================

// Run the model one position at a time, printing each token as it is chosen.
//
// While the position is still inside the prompt, the next token is simply the
// prompt's next token: the model reads the prompt and fills its key/value
// cache, and what it would have predicted is thrown away. After the prompt,
// the next token is the one the sampler picks.
//
// Generation stops after `tokenLimit` positions, at the model's maximum
// sequence length, or when the model produces the start token, which means it
// has finished its story and is beginning another.
export function generate(
  config: Config,
  weights: Weights,
  tokenizer: Tokenizer,
  prompt: string,
  tokenLimit: int,
  temperature: number,
): void {
  const promptTokens = encode(tokenizer, prompt);
  const standardOutput = process.stdout();
  const width = config.modelWidth;
  const hidden = config.hiddenWidth;
  const keyValueWidth = config.keyValueWidth;

  let keyCache: number[] = [];
  let valueCache: number[] = [];
  let token = promptTokens[0];
  const positionLimit = tokenLimit < config.maxSequenceLength ? tokenLimit : config.maxSequenceLength;
  const startedAt = Date.now();
  let tokensWritten = 0;

  for (let position = 0; position < positionLimit; position++) {
    // The residual stream starts as this token's row of the embedding table.
    let residual = toNumberArray(weights.tokenEmbeddings.subarray(token * width, (token + 1) * width));

    for (let layer = 0; layer < config.layerCount; layer++) {
      // --- Attention: look at the earlier tokens ---------------------------

      const attentionInput = rmsNormalize(residual, weights.attentionNormWeights, layer * width);

      // Query, key and value for this token. Query and key are rotated by
      // position; the value is not, because it is what gets passed on, not
      // what gets compared.
      const query = rotatePairs(
        multiplyMatrixByVector(attentionInput, weights.queryWeights, layer * width * width, width, width),
        position,
        config.headSize,
      );
      const key = rotatePairs(
        multiplyMatrixByVector(attentionInput, weights.keyWeights, layer * width * keyValueWidth, width, keyValueWidth),
        position,
        config.headSize,
      );
      const value = multiplyMatrixByVector(
        attentionInput,
        weights.valueWeights,
        layer * width * keyValueWidth,
        width,
        keyValueWidth,
      );

      // This token's key and value join the cache, so this position and every
      // later one can attend to them.
      keyCache = [...keyCache, ...key];
      valueCache = [...valueCache, ...value];

      const attended = attention(config, query, keyCache, valueCache, layer, position);
      const attentionOutput = multiplyMatrixByVector(
        attended,
        weights.attentionOutputWeights,
        layer * width * width,
        width,
        width,
      );
      residual = addVectors(residual, attentionOutput);

      // --- Feed-forward: work on this token on its own ---------------------

      const feedForwardInput = rmsNormalize(residual, weights.feedForwardNormWeights, layer * width);
      const gate = multiplyMatrixByVector(
        feedForwardInput,
        weights.feedForwardGateWeights,
        layer * hidden * width,
        width,
        hidden,
      );
      const up = multiplyMatrixByVector(
        feedForwardInput,
        weights.feedForwardUpWeights,
        layer * hidden * width,
        width,
        hidden,
      );
      const feedForwardOutput = multiplyMatrixByVector(
        swiGlu(gate, up),
        weights.feedForwardDownWeights,
        layer * width * hidden,
        hidden,
        width,
      );
      residual = addVectors(residual, feedForwardOutput);
    }

    // One score per vocabulary token.
    const finalVector = rmsNormalize(residual, weights.finalNormWeights, 0);
    const logits = multiplyMatrixByVector(finalVector, weights.classifierWeights, 0, width, config.vocabularySize);

    const stillInPrompt = position + 1 < promptTokens.length;
    const nextToken = stillInPrompt ? promptTokens[position + 1] : sampleToken(logits, temperature);
    if (nextToken == BEGINNING_OF_TEXT) break;

    standardOutput.write(decode(tokenizer, token, nextToken));
    token = nextToken;
    tokensWritten++;
  }

  standardOutput.write("\n");
  const elapsedMilliseconds = Date.now() - startedAt;
  console.error(`${tokensWritten} tokens in ${elapsedMilliseconds} ms`);
}

// ===========================================================================
// Tests
// ===========================================================================

test("multiplyMatrixByVector multiplies each row with the vector", () => {
  // The matrix [[1, 2, 3], [4, 5, 6]] times [1, 0, 1] is [1 + 3, 4 + 6].
  const matrix = Float32Array.from([1, 2, 3, 4, 5, 6]);
  const result = multiplyMatrixByVector([1.0, 0.0, 1.0], matrix, 0, 3, 2);
  expect(result.length).toBe(2);
  expect(result[0]).toBe(4);
  expect(result[1]).toBe(10);
});

test("multiplyMatrixByVector starts at the given offset", () => {
  // The first two floats belong to some other matrix and are skipped.
  const matrix = Float32Array.from([9, 9, 1, 1, 2, 2]);
  const result = multiplyMatrixByVector([1.0, 1.0], matrix, 2, 2, 2);
  expect(result[0]).toBe(2);
  expect(result[1]).toBe(4);
});

test("rmsNormalize scales to unit root-mean-square", () => {
  const result = rmsNormalize([3.0, 4.0], Float32Array.from([1, 1]), 0);
  const rootMeanSquare = Math.sqrt((result[0] * result[0] + result[1] * result[1]) / 2);
  expect(Math.round(rootMeanSquare * 1000)).toBe(1000);
  expect(result[1] > result[0]).toBe(true);
});

test("addVectors is elementwise", () => {
  const result = addVectors([1.0, 2.0], [10.0, 20.0]);
  expect(result[0]).toBe(11);
  expect(result[1]).toBe(22);
});

test("rotatePairs leaves position 0 unchanged", () => {
  // At position 0 every angle is 0, and a rotation by 0 does nothing.
  const result = rotatePairs([1.0, 2.0, 3.0, 4.0], 0, 4);
  expect(result[0]).toBe(1);
  expect(result[1]).toBe(2);
  expect(result[2]).toBe(3);
  expect(result[3]).toBe(4);
});

test("swiGlu is zero where the gate is zero", () => {
  // silu(0) = 0, and silu(2) = 2 / (1 + e^-2), about 1.76.
  const result = swiGlu([0.0, 2.0], [5.0, 1.0]);
  expect(result[0]).toBe(0);
  expect(result[1] > 1.7 && result[1] < 1.8).toBe(true);
});

test("indexOfLargest and greedy sampling pick the largest logit", () => {
  expect(indexOfLargest([0.1, 3.0, -2.0, 2.9])).toBe(1);
  expect(sampleToken([0.1, 3.0, -2.0, 2.9], 0.0)).toBe(1);
});

// A vocabulary small enough to follow by hand. "ab" (score 2) and " a"
// (score 1) are the only merges.
function tinyTokenizer(): Tokenizer {
  const words = ["<unk>", "<s>", "</s>", " ", "a", "b", "ab", " a", "<0x41>"];
  const scores = [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 2.0, 1.0, 0.0];
  const idsByWord = new Map<string, int>();
  for (let tokenId = 0; tokenId < words.length; tokenId++) idsByWord.set(words[tokenId], tokenId);
  return { words: words, scores: scores, idsByWord: idsByWord };
}

test("encode merges the highest-scoring pair first", () => {
  // " ", "a", "b" could merge as " a" (score 1) or as "ab" (score 2).
  // "ab" wins, leaving [start, " ", "ab"].
  const tokens = encode(tinyTokenizer(), "ab");
  expect(tokens.length).toBe(3);
  expect(tokens[0]).toBe(BEGINNING_OF_TEXT);
  expect(tokens[1]).toBe(3);
  expect(tokens[2]).toBe(6);
});

test("decode turns a byte token into its character", () => {
  expect(decode(tinyTokenizer(), 4, 8)).toBe("A");
});

test("decode drops the leading space after the start token", () => {
  expect(decode(tinyTokenizer(), BEGINNING_OF_TEXT, 7)).toBe("a");
  expect(decode(tinyTokenizer(), 4, 7)).toBe(" a");
});
