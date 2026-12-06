import { config as loadEnv } from "dotenv";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));
loadEnv({ path: join(__dirname, "..", ".env") });

export const IS_PROD = process.env.NODE_ENV === "production";

/**
 * Fuso da barbearia. Datas "de hoje", horários já passados e o prazo de cancelamento
 * são calculados nele, e não no fuso do servidor (containers rodam em UTC).
 */
export const APP_TIMEZONE = process.env.APP_TIMEZONE || "America/Sao_Paulo";
process.env.TZ = APP_TIMEZONE;

const WEAK_SECRETS = new Set(["change-me", "default-secret", "secret", "changeme", "teste"]);

// Funcao responsavel por exigir um JWT_SECRET definido; em producao, tambem forte (>= 32 caracteres e nao um valor de exemplo).
function readJwtSecret(): string {
  const secret = process.env.JWT_SECRET ?? "";
  if (!secret) {
    throw new Error("JWT_SECRET nao definido. Rode `npm run setup` para gerar o .env com uma chave aleatoria.");
  }
  const weak = WEAK_SECRETS.has(secret) || secret.length < 32;
  if (weak && IS_PROD) {
    throw new Error("JWT_SECRET fraco para producao: use pelo menos 32 caracteres aleatorios (ex.: openssl rand -hex 32).");
  }
  if (weak) {
    console.warn("[config] JWT_SECRET fraco: aceito so em desenvolvimento. Gere outro com `openssl rand -hex 32`.");
  }
  return secret;
}

export const JWT_SECRET = readJwtSecret();
export const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "15m";
