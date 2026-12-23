import { PNG } from "pngjs";

export function parsePngAsync(bytes: Buffer): Promise<PNG> {
  return new Promise((resolve, reject) => {
    new PNG().parse(bytes, (error, data) => {
      if (error || !data) reject(error ?? new Error("invalid PNG"));
      else resolve(data);
    });
  });
}

/** 완전히 투명한 픽셀과 보이는 픽셀이 모두 있는지. 알파 채널이 있어도 전부 불투명하거나 빈 그림일 수 있다. */
export function hasTransparentBackground(image: Pick<PNG, "data">): boolean {
  let transparent = false;
  let visible = false;

  for (let i = 3; i < image.data.length; i += 4) {
    transparent ||= image.data[i] === 0;
    visible ||= image.data[i]! > 0;

    if (transparent && visible) return true;
  }

  return false;
}
