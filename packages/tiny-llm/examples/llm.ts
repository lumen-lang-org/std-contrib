// The tiny-llm command line: generate a story from a prompt.
//
//   lumen compile --release-fast examples/llm.ts
//   ./llm "Once upon a time" 200             # prompt, tokens
//   ./llm "Tom and Sam" 200 0.9              # temperature
//   ./llm "Once" 200 0 stories15M.bin tokenizer.bin
//
// LUMEN_THREADS=1 runs the matrix multiplies on one core.
import { readConfig, readWeights, readTokenizer, generate } from "../tiny-llm.ts";

const commandLineArguments = process.argv;
const modelPath = commandLineArguments.length > 4 ? commandLineArguments[4] : "stories260K.bin";
const tokenizerPath = commandLineArguments.length > 5 ? commandLineArguments[5] : "tok512.bin";
const prompt = commandLineArguments.length > 1 ? commandLineArguments[1] : "Once upon a time";
const tokenLimit = (commandLineArguments.length > 2 ? parseInt(commandLineArguments[2]) : 256) ?? 256;
const temperature = (commandLineArguments.length > 3 ? parseFloat(commandLineArguments[3]) : 0.0) ?? 0.0;

const modelBytes = Buffer.from(fs.readFileSync(modelPath));
const config = readConfig(modelBytes);
const weights = readWeights(modelBytes, config);
const tokenizer = readTokenizer(tokenizerPath, config.vocabularySize);
generate(config, weights, tokenizer, prompt, tokenLimit, temperature);
