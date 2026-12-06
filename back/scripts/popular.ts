import bcrypt from "bcryptjs";
import { randomBytes } from "crypto";
import { readFileSync } from "fs";
import { z } from "zod";
import { pool } from "../src/bd";
import { emailSchema, telefoneSchema } from "../src/utils/validation";

/**
 * Cadastra especialidades, serviços e barbeiros a partir de um JSON (veja deploy/dados.exemplo.json).
 * Pode rodar de novo: especialidade e serviço são atualizados pelo nome; barbeiro que já existe (email)
 * não é alterado, só ganha as especialidades listadas. Barbeiros novos recebem uma senha aleatória,
 * mostrada uma única vez no final (dá para trocar depois pela tela do admin).
 *
 * Uso: npm run -s popular < dados.json      (ou: npm run -s popular -- caminho/dados.json)
 */

const especialidade = z.object({
  nome: z.string().trim().min(2).max(100),
  descricao: z.string().trim().max(1000).optional(),
});

const servico = z.object({
  nome: z.string().trim().min(2).max(100),
  descricao: z.string().trim().max(1000).optional(),
  valor: z.number().positive(),
  duracao_min: z
    .number()
    .int()
    .refine((m) => m % 30 === 0 && m >= 30 && m <= 120, { message: "duracao_min deve ser 30, 60, 90 ou 120." }),
  especialidade: z.string().trim().min(2),
});

const barbeiro = z.object({
  nome: z.string().trim().min(2).max(100),
  email: emailSchema,
  telefone: telefoneSchema.optional(),
  cor: z.string().regex(/^#[0-9A-Fa-f]{6}$/, { message: "cor no formato #RRGGBB." }).optional(),
  admin: z.boolean().optional(),
  especialidades: z.array(z.string().trim().min(2)).default([]),
});

const dados = z.object({
  especialidades: z.array(especialidade).default([]),
  servicos: z.array(servico).default([]),
  barbeiros: z.array(barbeiro).default([]),
});

// Funcao responsavel por gerar uma senha aleatoria que cumpre a regra de senha forte do app.
const novaSenha = () => `${randomBytes(9).toString("base64url")}Aa1!`;

async function lerEntrada(): Promise<string> {
  const arquivo = process.argv[2];
  if (arquivo) return readFileSync(arquivo, "utf8");
  const partes: Buffer[] = [];
  for await (const chunk of process.stdin) partes.push(chunk as Buffer);
  return Buffer.concat(partes).toString("utf8");
}

async function main() {
  const texto = (await lerEntrada()).replace(/^﻿/, "");
  if (!texto.trim()) throw new Error("Nenhum JSON recebido. Use: npm run -s popular < dados.json");

  const parsed = dados.safeParse(JSON.parse(texto));
  if (!parsed.success) {
    for (const issue of parsed.error.issues) console.error(`- ${issue.path.join(".")}: ${issue.message}`);
    throw new Error("JSON invalido.");
  }
  const { especialidades, servicos, barbeiros } = parsed.data;
  const senhasNovas: { email: string; senha: string }[] = [];
  const rounds = Number(process.env.BCRYPT_SALT_ROUNDS || 12);

  await pool.transaction(async (q) => {
    const idEspecialidade = async (nome: string): Promise<number> => {
      const [rows] = await q("SELECT id_especialidade FROM especialidade WHERE LOWER(nome) = LOWER(?) LIMIT 1", [nome]);
      const id = (rows as { id_especialidade: number }[])[0]?.id_especialidade;
      if (!id) throw new Error(`Especialidade "${nome}" nao existe: inclua-a em "especialidades".`);
      return id;
    };

    for (const e of especialidades) {
      const [rows] = await q("SELECT id_especialidade FROM especialidade WHERE LOWER(nome) = LOWER(?) LIMIT 1", [e.nome]);
      const atual = (rows as { id_especialidade: number }[])[0];
      if (atual) {
        await q("UPDATE especialidade SET descricao = ? WHERE id_especialidade = ?", [e.descricao ?? null, atual.id_especialidade]);
        console.log(`especialidade (atualizada): ${e.nome}`);
      } else {
        await q("INSERT INTO especialidade (nome, descricao) VALUES (?, ?)", [e.nome, e.descricao ?? null]);
        console.log(`especialidade (nova): ${e.nome}`);
      }
    }

    for (const s of servicos) {
      const esp = await idEspecialidade(s.especialidade);
      const blocos = s.duracao_min / 30;
      const [rows] = await q("SELECT id_servico FROM servicos WHERE LOWER(nome) = LOWER(?) LIMIT 1", [s.nome]);
      const atual = (rows as { id_servico: number }[])[0];
      if (atual) {
        await q(
          "UPDATE servicos SET descricao = ?, valor = ?, tempo_medio = ?, id_especialidade = ? WHERE id_servico = ?",
          [s.descricao ?? null, s.valor, blocos, esp, atual.id_servico]
        );
        console.log(`servico (atualizado): ${s.nome}`);
      } else {
        await q(
          "INSERT INTO servicos (nome, descricao, valor, tempo_medio, id_especialidade) VALUES (?, ?, ?, ?, ?)",
          [s.nome, s.descricao ?? null, s.valor, blocos, esp]
        );
        console.log(`servico (novo): ${s.nome}`);
      }
    }

    for (const b of barbeiros) {
      const [cli] = await q("SELECT 1 FROM clientes WHERE LOWER(email) = LOWER(?) LIMIT 1", [b.email]);
      if ((cli as unknown[]).length) throw new Error(`${b.email} ja e de um cliente.`);

      const [rows] = await q("SELECT id_barbeiro FROM barbeiros WHERE LOWER(email) = LOWER(?) LIMIT 1", [b.email]);
      let id = (rows as { id_barbeiro: number }[])[0]?.id_barbeiro;
      if (id) {
        console.log(`barbeiro (ja existia, mantido): ${b.email}`);
      } else {
        const senha = novaSenha();
        const [res] = await q(
          `INSERT INTO barbeiros (nome, telefone, email, senha, contratacao, admin, cor)
           VALUES (?, ?, ?, ?, CURRENT_DATE, ?, ?)`,
          [b.nome, b.telefone ?? null, b.email, await bcrypt.hash(senha, rounds), b.admin ?? false, b.cor ?? "#1e88e5"]
        );
        id = Number((res as { insertId?: number }).insertId);
        senhasNovas.push({ email: b.email, senha });
        console.log(`barbeiro (novo): ${b.email}`);
      }
      for (const nome of b.especialidades) {
        await q(
          "INSERT INTO barbeiro_especialidade (id_barbeiro, id_especialidade) VALUES (?, ?) ON CONFLICT DO NOTHING",
          [id, await idEspecialidade(nome)]
        );
      }
    }
  });

  if (senhasNovas.length) {
    console.log("\nSenhas dos barbeiros novos (aparecem so agora; troque pela tela do admin se quiser):");
    for (const s of senhasNovas) console.log(`  ${s.email}  ${s.senha}`);
  }
  console.log("\nPronto.");
}

main()
  .catch((err) => {
    console.error("Falha:", (err as Error).message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
