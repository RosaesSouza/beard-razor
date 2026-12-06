import bcrypt from "bcryptjs";
import { z } from "zod";
import { pool } from "../src/bd";
import { emailInUse, emailSchema, senhaForteSchema } from "../src/utils/validation";

/**
 * Cria um barbeiro admin (o seed não roda em produção).
 * Uso: ADMIN_NOME="..." ADMIN_EMAIL="..." ADMIN_SENHA="..." npm run create-admin
 */
const input = z
  .object({
    nome: z.string().trim().min(2, { message: "ADMIN_NOME: pelo menos 2 caracteres." }).max(100),
    email: emailSchema,
    senha: senhaForteSchema,
  })
  .safeParse({
    nome: process.env.ADMIN_NOME,
    email: process.env.ADMIN_EMAIL,
    senha: process.env.ADMIN_SENHA,
  });

async function main() {
  if (!input.success) {
    console.error("Dados invalidos:", input.error.issues.map((i) => i.message).join(" | "));
    console.error('Uso: ADMIN_NOME="Nome" ADMIN_EMAIL="email" ADMIN_SENHA="senha forte" npm run create-admin');
    process.exitCode = 1;
    return;
  }
  const { nome, email, senha } = input.data;

  if (await emailInUse(email)) {
    console.error(`Ja existe uma conta com ${email}.`);
    process.exitCode = 1;
    return;
  }

  const hash = await bcrypt.hash(senha, Number(process.env.BCRYPT_SALT_ROUNDS || 12));
  const [result] = await pool.query(
    `INSERT INTO barbeiros (nome, email, senha, admin, contratacao)
     VALUES (?, ?, ?, TRUE, CURRENT_DATE)`,
    [nome, email, hash]
  );
  console.log(`Admin criado: ${email} (id ${(result as { insertId?: number }).insertId}).`);
}

main()
  .catch((err) => {
    console.error("Falha ao criar admin:", (err as Error).message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
