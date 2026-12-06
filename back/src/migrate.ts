import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { pool } from "./bd";

const INIT_SQL = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "init.sql");

/**
 * Ajustes idempotentes para bancos criados por versões antigas do init.sql (que só roda em banco novo).
 * Roda a cada subida da API e só mexe no que ainda estiver diferente.
 */

// Excluir barbeiro, cliente, serviço ou especialidade não pode mais apagar reservas/serviços em cascata.
const RESTRICT_FKS = [
  { table: "reservas", name: "reservas_id_barbeiro_fkey", column: "id_barbeiro", ref: "barbeiros(id_barbeiro)" },
  { table: "reservas", name: "reservas_id_cliente_fkey", column: "id_cliente", ref: "clientes(id_cliente)" },
  { table: "reservas", name: "reservas_id_servico_fkey", column: "id_servico", ref: "servicos(id_servico)" },
  { table: "servicos", name: "servicos_id_especialidade_fkey", column: "id_especialidade", ref: "especialidade(id_especialidade)" },
];

// Funcao responsavel por trocar ON DELETE CASCADE por RESTRICT nas chaves que guardam historico.
async function restrictForeignKeys() {
  const [rows] = await pool.query(
    "SELECT conname FROM pg_constraint WHERE contype = 'f' AND confdeltype = 'c' AND conname = ANY(?)",
    [RESTRICT_FKS.map((fk) => fk.name)]
  );
  const cascading = new Set((rows as { conname: string }[]).map((r) => r.conname));
  for (const fk of RESTRICT_FKS.filter((f) => cascading.has(f.name))) {
    await pool.query(
      `ALTER TABLE ${fk.table}
         DROP CONSTRAINT ${fk.name},
         ADD CONSTRAINT ${fk.name} FOREIGN KEY (${fk.column}) REFERENCES ${fk.ref} ON DELETE RESTRICT`
    );
    console.log(`[migrate] ${fk.name}: ON DELETE RESTRICT`);
  }
}

// Funcao responsavel por deixar emails em minusculas e impedir duplicatas que so mudam maiusculas/minusculas.
async function normalizeEmails() {
  for (const table of ["clientes", "barbeiros"]) {
    try {
      await pool.query(`UPDATE ${table} SET email = LOWER(TRIM(email)) WHERE email <> LOWER(TRIM(email))`);
      await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS ${table}_email_lower_unique ON ${table} (LOWER(email))`);
    } catch (err) {
      // Duas contas com o mesmo email em caixas diferentes: precisa de decisão manual.
      console.warn(`[migrate] ${table}: emails duplicados ignorando maiúsculas; ajuste manualmente.`, (err as Error).message);
    }
  }
}

export async function migrate() {
  // Cria o que faltar (o init.sql só usa IF NOT EXISTS). Assim a API funciona num banco vazio de um
  // Postgres já existente, sem depender do script de inicialização do container.
  await pool.exec(readFileSync(INIT_SQL, "utf8"));
  await restrictForeignKeys();
  await normalizeEmails();
}
