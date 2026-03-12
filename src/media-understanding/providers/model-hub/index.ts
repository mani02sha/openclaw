import type { MediaUnderstandingProvider } from "../../types.js";
import { describeImageWithModel } from "../image.js";

export const modelHubProvider: MediaUnderstandingProvider = {
  id: "model-hub",
  capabilities: ["image"],
  describeImage: describeImageWithModel,
};
