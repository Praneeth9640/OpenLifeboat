/** The key in .env.example. It is public, so anything encrypted with it is not protected. */
const EXAMPLE_KEY = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";

export function usesExampleKey(envKey = process.env.OPENLIFEBOAT_ENCRYPTION_KEY): boolean {
  return envKey === EXAMPLE_KEY;
}

export function getMasterKey(envKey = process.env.OPENLIFEBOAT_ENCRYPTION_KEY): Buffer {
  if (!envKey) {
    throw new Error("OPENLIFEBOAT_ENCRYPTION_KEY is required");
  }
  const key = Buffer.from(envKey, "base64");
  if (key.length < 32) {
    throw new Error("OPENLIFEBOAT_ENCRYPTION_KEY must decode to at least 32 bytes");
  }
  return key.subarray(0, 32);
}
