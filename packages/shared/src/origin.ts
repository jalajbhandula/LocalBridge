export function parseOrigin(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("Unsupported origin");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Unsupported origin");
  }

  return url.origin;
}
