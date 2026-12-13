import { normalize } from "../utils/vectorMath.js";
import { pipeline, env } from "@xenova/transformers";

// Disable local models fallback to ensure it downloads from HuggingFace Hub on first run
env.allowLocalModels = false;

export interface AIEmbeddingResult {
  vector: number[];
  provider: "gemini" | "local";
  model: string;
}

/**
 * Singleton for Transformers.js pipeline.
 */
class LocalEmbeddingEngine {
  static task = "feature-extraction" as const;
  static model = "Xenova/all-MiniLM-L6-v2";
  static instance: any = null;

  static async getInstance() {
    if (this.instance === null) {
      this.instance = await pipeline(this.task, this.model);
    }
    return this.instance;
  }
}

/**
 * Local vector embedding gateway with deterministic fallback.
 */
export class AIGateway {
  /**
   * Generates dense vector embeddings using local Transformers.js model as primary,
   * avoiding external API costs and latencies completely.
   */
  static async generateEmbedding(text: string): Promise<AIEmbeddingResult> {
    try {
      // 1. Primary: Local Transformers.js (Xenova/all-MiniLM-L6-v2)
      // Generates a 384-dimensional vector natively in Node.js
      const extractor = await LocalEmbeddingEngine.getInstance();
      const output = await extractor(text, { pooling: "mean", normalize: true });
      const vector = Array.from(output.data) as number[];

      return {
        vector,
        provider: "local",
        model: "Transformers.js/all-MiniLM-L6-v2",
      };
    } catch (err) {
      console.error("[AIGateway] Transformers.js failed, falling back to basic deterministic hash.", err);
    }

    // 2. Ultimate Safe Fallback
    return {
      vector: createLocalDenseProjection(text),
      provider: "local",
      model: "deterministic-dense-projection-384",
    };
  }
}

/**
 * Generates an in-memory 384-dimensional normalized projection vector
 * purely as an ultimate fallback if Transformers.js fails.
 */
function createLocalDenseProjection(text: string): number[] {
  const dim = 384; // Matched to all-MiniLM-L6-v2
  const vector = new Array(dim).fill(0);
  const words = text.toLowerCase().split(/\W+/).filter(Boolean);

  for (let wIdx = 0; wIdx < words.length; wIdx++) {
    const word = words[wIdx];
    let hash = 0;
    for (let i = 0; i < word.length; i++) {
      hash = (hash << 5) - hash + word.charCodeAt(i);
      hash |= 0;
    }
    const baseIdx = Math.abs(hash) % dim;
    vector[baseIdx] += 1.0 / (wIdx + 1);
    vector[(baseIdx + 13) % dim] += 0.5;
    vector[(baseIdx + 37) % dim] += 0.25;
  }

  return normalize(vector);
}
