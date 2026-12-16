// The tiny-llm command line: generate a story from a prompt.
//
//   lumen compile --release-fast examples/llm.ts
//   ./llm "Once upon a time" 200             # prompt, tokens
//   ./llm "Tom and Sam" 200 0.9              # temperature
//   ./llm "Once" 200 0 stories15M.bin tokenizer.bin
//
// LUMEN_THREADS=1 runs the matrix multiplies on one core.
import { readConfig, readWeights, readTokenizer, generate } from "../tiny-llm.ts";

const args = process.argv;
const modelPath = args.length > 4 ? args[4] : "stories260K.bin";
const tokPath = args.length > 5 ? args[5] : "tok512.bin";
const prompt = args.length > 1 ? args[1] : "Once upon a time";
const steps = (args.length > 2 ? parseInt(args[2]) : 256) ?? 256;
const temperature = (args.length > 3 ? parseFloat(args[3]) : 0.0) ?? 0.0;

const model = Buffer.from(fs.readFileSync(modelPath));
const config = readConfig(model);
const weights = readWeights(model, config);
const tokenizer = readTokenizer(tokPath, config.vocab);
generate(config, weights, tokenizer, prompt, steps, temperature);
