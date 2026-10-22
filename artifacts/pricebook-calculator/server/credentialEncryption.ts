import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

const VERSION = "v1";
const ALGORITHM = "aes-256-gcm";

function getEncryptionKey(): Buffer {
  const configuredKey = process.env.WORKSPACE_CREDENTIALS_KEY;
  if (!configuredKey) {
    const sessionSecret = process.env.SESSION_SECRET;
    if (!sessionSecret || sessionSecret.length < 32) {
      throw new Error("Workspace credential encryption is not configured.");
    }
    // Domain separation keeps the encryption key distinct from the session key.
    // Keep SESSION_SECRET stable, or configure a dedicated key before storing credentials.
    return Buffer.from(hkdfSync("sha256", sessionSecret, "pricebook-calc", "workspace-credentials-v1", 32));
  }

  const key = /^[a-f0-9]{64}$/i.test(configuredKey)
    ? Buffer.from(configuredKey, "hex")
    : Buffer.from(configuredKey, "base64");

  if (key.length !== 32) {
    throw new Error("Workspace credential encryption key must be 32 bytes (64 hex characters or base64).");
  }
  return key;
}

export function encryptCredential(value: string): string {
  if (!value) return "";
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, getEncryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${VERSION}.${iv.toString("base64")}.${tag.toString("base64")}.${ciphertext.toString("base64")}`;
}

export function decryptCredential(value: string | null | undefined): string {
  if (!value) return "";
  const [version, encodedIv, encodedTag, encodedCiphertext, extra] = value.split(".");
  if (version !== VERSION || !encodedIv || !encodedTag || !encodedCiphertext || extra) {
    throw new Error("A saved credential is not encrypted with the current workspace key. Re-enter it to continue.");
  }

  try {
    const decipher = createDecipheriv(
      ALGORITHM,
      getEncryptionKey(),
      Buffer.from(encodedIv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(encodedTag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(encodedCiphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new Error("Unable to decrypt a saved workspace credential. Check the workspace encryption key or re-enter the credential.");
  }
}

export function isEncryptedCredential(value: string | null | undefined): boolean {
  return !!value && value.startsWith(`${VERSION}.`);
}
