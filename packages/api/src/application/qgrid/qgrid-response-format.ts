import { type JsonValue } from "../../utils/providers/common/provider-types";
import {
  CODEX_IMAGE_GENERATION_MODEL,
  resolveImageGenerationOptions,
} from "./qgrid-image-generation";
import {
  type ImageGenerationMetadata,
  type QgridContent,
  type QueryInput,
  type QueryOutput,
} from "./qgrid.types";

export const CODEX_IMAGE_GENERATION_TOOL_CONFIG = {
  type: "image_generation",
  outputFormat: "png",
} as const;

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function formatResponseForLog(result: QueryOutput): string {
  return result.content
    .flatMap((item) => {
      if (item.type === "text") return [item.text];

      if (item.type === "image") return [formatImagePartForLog(item)];

      return [];
    })
    .filter((part) => part.length > 0)
    .join("\n");
}

export function getImageParts(result: QueryOutput): Extract<QgridContent, { type: "image" }>[] {
  return result.content.filter((item) => item.type === "image");
}

export function formatImagePartForLog(image: Extract<QgridContent, { type: "image" }>): string {
  const alt = escapeHtmlAttribute(image.revisedPrompt ?? "generated image");

  return `<img src="data:${image.mediaType ?? "image/png"};base64,${image.data}" alt="${alt}" />`;
}

/** Stands in for an image the run's response already carries, so the request log stores it once. */
export function imagePlaceholderForLog(mediaType: string | undefined, base64: string): string {
  return `[image ${mediaType ?? "image/png"} ${base64ByteSize(base64)} bytes, shown in the response]`;
}

export function imageGenerationToolArgs(
  args: QueryInput,
  options: { includeInputImages?: boolean; generation?: ImageGenerationMetadata } = {},
): string {
  const resolved = resolveImageGenerationOptions(args.imageGenerationOptions);

  // The run's input_images column keeps the bytes; the step keeps only what was sent.
  const inputImages =
    options.includeInputImages === false
      ? []
      : extractInputImagesForToolArgs(args).map(({ mediaType, url, byteSize }) => ({
          mediaType,
          url,
          byteSize,
        }));

  // Keys are assigned in their serialized order; request logs store this JSON text.
  const toolArgs: Record<string, JsonValue> = {};
  toolArgs.prompt = args.prompt;

  if (inputImages.length > 0) toolArgs.inputImages = inputImages;
  toolArgs.driverModel = args.model ?? null;

  if (args.model?.startsWith("grok/")) {
    // Grok runs its server-side image tool; the turn's provider cost already includes the image.
    toolArgs.tool = { type: "image_generation", provider: "grok" };
    toolArgs.cost = "included in the provider-reported turn cost";

    return JSON.stringify(toolArgs);
  }

  const tool: Record<string, JsonValue> = {};
  Object.assign(tool, CODEX_IMAGE_GENERATION_TOOL_CONFIG);

  if (args.imageGenerationOptions?.outputFormat) {
    tool.outputFormat = args.imageGenerationOptions.outputFormat;
  }

  toolArgs.tool = tool;

  if (args.imageGenerationOptions) toolArgs.requestedOptions = args.imageGenerationOptions;

  if (options.generation) {
    toolArgs.observedGeneration = options.generation;
  } else {
    toolArgs.pricingAssumption = {
      model: CODEX_IMAGE_GENERATION_MODEL,
      quality: resolved.quality,
      size: resolved.size,
    };
  }

  return JSON.stringify(toolArgs);
}

/** `imagesInResponse`: the run's response stores these images, so the steps keep placeholders. */
export function buildImageGenerationToolSteps(
  args: QueryInput,
  images: Extract<QgridContent, { type: "image" }>[],
  stepIndex: number,
  imagesInResponse: boolean,
): Array<{
  step_index: number;
  type: "tool_call";
  tool_call_index: number;
  tool_call_id: string;
  tool_name: "image_generation";
  tool_args: string;
  tool_result: string;
}> {
  if (images.length === 0) return [];

  return images.map((image, index) => ({
    step_index: stepIndex,
    type: "tool_call",
    tool_call_index: index,
    tool_call_id: `image_generation:${stepIndex}:${index}`,
    tool_name: "image_generation",
    tool_args: imageGenerationToolArgs(args, {
      includeInputImages: index === 0,
      generation: image.generation,
    }),
    tool_result: imagesInResponse
      ? imagePlaceholderForLog(image.mediaType, image.data)
      : formatImagePartForLog(image),
  }));
}

type LoggedInputImage = {
  mediaType?: string;
  data?: string;
  url?: string;
  byteSize?: number;
};

export function extractInputImagesForToolArgs(args: QueryInput): LoggedInputImage[] {
  const images = args.input?.filter((item) => item.type === "image") ?? [];

  return images.map((image) => {
    const dataUrl = parseDataUrl(image.url);

    if (!dataUrl) return { url: image.url };

    if (dataUrl.isBase64 && dataUrl.mediaType.toLowerCase().startsWith("image/")) {
      return {
        mediaType: dataUrl.mediaType,
        data: dataUrl.data,
        byteSize: base64ByteSize(dataUrl.data),
      };
    }

    const logged: LoggedInputImage = {
      mediaType: dataUrl.mediaType,
      url: `[data-url ${image.url.length} chars]`,
    };

    if (dataUrl.isBase64) logged.byteSize = base64ByteSize(dataUrl.data);

    return logged;
  });
}

function parseDataUrl(
  value: string,
): { mediaType: string; data: string; isBase64: boolean } | null {
  if (value.length < 6 || value.slice(0, 5).toLowerCase() !== "data:") return null;
  const comma = value.indexOf(",", 5);

  if (comma === -1) return null;
  const meta = value.slice(5, comma);
  const semi = meta.indexOf(";");
  const mediaType = semi === -1 ? meta : meta.slice(0, semi);

  if (mediaType.length === 0) return null;

  let isBase64 = false;

  if (semi !== -1) {
    for (const part of meta.slice(semi + 1).split(";")) {
      if (part.toLowerCase() === "base64") {
        isBase64 = true;
        break;
      }
    }
  }

  return { mediaType, data: value.slice(comma + 1), isBase64 };
}

function base64ByteSize(value: string): number {
  if (!/\s/.test(value)) {
    const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;

    return Math.max(Math.floor((value.length * 3) / 4) - padding, 0);
  }

  let effectiveLength = 0;
  let last = 0;
  let secondLast = 0;

  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);

    if (code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09 || code === 0x0c) {
      continue;
    }

    secondLast = last;
    last = code;
    effectiveLength += 1;
  }

  const padding = last === 0x3d ? (secondLast === 0x3d ? 2 : 1) : 0;

  return Math.max(Math.floor((effectiveLength * 3) / 4) - padding, 0);
}
