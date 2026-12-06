import { Request, Response, NextFunction } from "express";
import { z } from "zod";
import { pool } from "../bd";

/** Email sempre gravado e comparado em minúsculas (o login também normaliza). */
export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email({ message: "Email inválido." })
  .max(100, { message: "Email muito longo." });

export const senhaForteSchema = z
  .string()
  .min(6, { message: "Senha deve ter pelo menos 6 caracteres." })
  .max(128, { message: "Senha muito longa." })
  .regex(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z\d]).{6,128}$/, {
    message: "Senha deve ter no mínimo 6 caracteres com letra maiúscula, minúscula, número e símbolo.",
  });

/** Telefone opcional: vazio vira null (assim dá para apagar o campo numa edição). */
export const telefoneSchema = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? null : v),
  z
    .string()
    .trim()
    .regex(/^(\(\d{2}\)\s?\d{4,5}-\d{4}|\d{10,11})$/, {
      message: "Telefone inválido. Use o formato (11) 99999-9999.",
    })
    .nullable()
);

/** Data opcional (YYYY-MM-DD): vazio vira null. */
export const optionalDate = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? null : v), schema.nullable());

// Funcao responsavel por validar o corpo da requisicao com Zod e interromper o fluxo com erro 422 quando os dados forem invalidos.
export function validate(schema: z.ZodTypeAny) {
  return (req: Request, res: Response, next: NextFunction): Response | void => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      const errors = result.error.issues.map((issue) => issue.message);
      return res.status(422).json({ message: errors[0], errors });
    }
    req.body = result.data;
    return next();
  };
}

export type AccountTable = "clientes" | "barbeiros";

/**
 * O login procura o email nas duas tabelas, então ele precisa ser único entre clientes e barbeiros.
 * `except` ignora a própria conta numa edição.
 */
export async function emailInUse(email: string, except?: { table: AccountTable; id: number }): Promise<boolean> {
  const [rows] = await pool.query(
    `SELECT 1 FROM clientes WHERE LOWER(email) = LOWER(?) AND NOT (? = 'clientes' AND id_cliente = ?)
     UNION ALL
     SELECT 1 FROM barbeiros WHERE LOWER(email) = LOWER(?) AND NOT (? = 'barbeiros' AND id_barbeiro = ?)
     LIMIT 1`,
    [email, except?.table ?? "", except?.id ?? 0, email, except?.table ?? "", except?.id ?? 0]
  );
  return (rows as unknown[]).length > 0;
}
