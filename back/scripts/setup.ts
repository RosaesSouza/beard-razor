import { existsSync, readFileSync, writeFileSync } from "fs";
import { randomBytes } from "crypto";
import { join } from "path";
import { fileURLToPath } from "url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const projectRoot = join(__dirname, "..");
const envExamplePath = join(projectRoot, ".env.example");
const envPath = join(projectRoot, ".env");

if (!existsSync(envExamplePath)) {
  console.error("Arquivo .env.example nao encontrado.");
  process.exit(1);
}

if (existsSync(envPath)) {
  console.log(".env ja existe. Nenhuma alteracao foi feita.");
  process.exit(0);
}

// Segredos gerados na hora: nada de chave ou senha de exemplo indo parar num servidor.
const env = readFileSync(envExamplePath, "utf8")
  .replace(/^JWT_SECRET=.*$/m, `JWT_SECRET=${randomBytes(32).toString("hex")}`)
  .replace(/^DB_PASS=.*$/m, `DB_PASS=${randomBytes(24).toString("hex")}`);

writeFileSync(envPath, env, { mode: 0o600 });
console.log(".env criado a partir de .env.example, com JWT_SECRET e DB_PASS aleatorios.");
