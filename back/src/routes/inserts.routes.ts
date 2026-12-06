import { Router, Request, Response } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { pool, Query } from "../bd";
import { APP_TIMEZONE } from "../config";
import {
  authRequired,
  barberAdminRequired,
  isBarberAdminUser,
  isBarberNonAdminUser,
} from "../middlewares/auth";
import { sendServerError, isDuplicateError, isForeignKeyError } from "../utils/httpErrors";
import {
  emailInUse,
  emailSchema,
  optionalDate,
  senhaForteSchema,
  telefoneSchema,
  validate,
} from "../utils/validation";

const router = Router();
const BCRYPT_SALT_ROUNDS = Number(process.env.BCRYPT_SALT_ROUNDS || 12);

/** Agenda em blocos de 30 minutos, das 08:00 às 18:00 (o serviço tem de terminar até as 18:00). */
const SLOT_MINUTES = 30;
const OPENING_MINUTES = 8 * 60;
const CLOSING_MINUTES = 18 * 60;

router.use(authRequired);

// Funcao responsavel por calcular, no fuso da barbearia, a data de hoje sem horario.
function todayInAppTz(): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

const nascimentoSchema = z
  .string()
  .date()
  .refine((value) => {
    const birth = new Date(`${value}T00:00:00`);
    const today = todayInAppTz();
    const minDate = new Date(today.getFullYear() - 18, today.getMonth(), today.getDate());
    return birth <= minDate;
  }, {
    message: "Data de nascimento invalida. O barbeiro deve ter no minimo 18 anos.",
  });

const contratacaoSchema = z
  .string()
  .date()
  .refine((value) => new Date(`${value}T00:00:00`) <= todayInAppTz(), {
    message: "Data de contratacao invalida. Nao pode ser futura.",
  });

const nomeSchema = z.string().trim().min(2, { message: "Nome deve ter pelo menos 2 caracteres." }).max(100);
const corSchema = z.string().regex(/^#[0-9A-Fa-f]{6}$/, { message: "Cor invalida." });

const clienteSchema = z.object({
  nome: nomeSchema,
  telefone: telefoneSchema.optional(),
  email: emailSchema,
  senha: senhaForteSchema,
});

const clienteUpdateSchema = z
  .object({
    nome: nomeSchema.optional(),
    telefone: telefoneSchema.optional(),
    email: emailSchema.optional(),
    senha: senhaForteSchema.optional(),
  })
  .refine((payload) => Object.keys(payload).length > 0, {
    message: "Informe ao menos um campo para atualizar.",
  });

const barbeiroSchema = z.object({
  nome: nomeSchema,
  telefone: telefoneSchema.optional(),
  email: emailSchema,
  senha: senhaForteSchema,
  nascimento: optionalDate(nascimentoSchema).optional(),
  contratacao: optionalDate(contratacaoSchema).optional(),
  admin: z.boolean().optional(),
  cor: corSchema.optional(),
});

const barbeiroUpdateSchema = z
  .object({
    nome: nomeSchema.optional(),
    telefone: telefoneSchema.optional(),
    email: emailSchema.optional(),
    senha: senhaForteSchema.optional(),
    nascimento: optionalDate(nascimentoSchema).optional(),
    contratacao: optionalDate(contratacaoSchema).optional(),
    admin: z.boolean().optional(),
    cor: corSchema.optional(),
  })
  .refine((payload) => Object.keys(payload).length > 0, {
    message: "Informe ao menos um campo para atualizar.",
  });

const especialidadeSchema = z.object({
  nome: z.string().trim().min(2).max(100),
  descricao: z.string().trim().max(1000).optional().nullable(),
});

const servicoSchema = z.object({
  nome: z.string().trim().min(2).max(100),
  descricao: z.string().trim().max(1000).optional().nullable(),
  valor: z.coerce.number().positive(),
  tempo_medio: z.coerce.number().int().min(1).max(4),
  id_especialidade: z.coerce.number().int().positive(),
});

const servicoUpdateSchema = z
  .object({
    nome: z.string().trim().min(2).max(100).optional(),
    descricao: z.string().trim().max(1000).optional().nullable(),
    valor: z.coerce.number().positive().optional(),
    tempo_medio: z.coerce.number().int().min(1).max(4).optional(),
    id_especialidade: z.coerce.number().int().positive().optional(),
  })
  .refine((payload) => Object.keys(payload).length > 0, {
    message: "Informe ao menos um campo para atualizar.",
  });

const barbeiroEspecialidadeSchema = z.object({
  id_barbeiro: z.coerce.number().int().positive(),
  id_especialidade: z.coerce.number().int().positive(),
});

const especialidadesDoBarbeiroSchema = z.object({
  especialidades: z.array(z.coerce.number().int().positive()).max(100),
});

/** Horário de início em bloco de 30 min (HH:00 ou HH:30) dentro do expediente. */
const horarioSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):(00|30)(:00)?$/, {
    message: "Horario deve ser em blocos de 30 minutos (ex.: 09:00 ou 09:30).",
  })
  .refine((value) => {
    const minutes = toMinutes(value);
    return minutes >= OPENING_MINUTES && minutes < CLOSING_MINUTES;
  }, {
    message: "Agendamentos só são permitidos entre 08:00 e 18:00",
  });

const reservaSchema = z.object({
  id_barbeiro: z.coerce.number().int().positive(),
  id_cliente: z.coerce.number().int().positive(),
  id_servico: z.coerce.number().int().positive(),
  data: z.string().date(),
  horario_inicial: horarioSchema,
});

const reservaUpdateSchema = z
  .object({
    id_barbeiro: z.coerce.number().int().positive().optional(),
    id_cliente: z.coerce.number().int().positive().optional(),
    id_servico: z.coerce.number().int().positive().optional(),
    data: z.string().date().optional(),
    horario_inicial: horarioSchema.optional(),
  })
  .refine((payload) => Object.keys(payload).length > 0, {
    message: "Informe ao menos um campo para atualizar.",
  });

// Funcao responsavel por converter "HH:MM[:SS]" em minutos desde a meia-noite.
function toMinutes(time: string): number {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

const parseId = (raw: unknown): number | null => {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
};

/** Valor enviado (inclusive null, para apagar) ou o atual quando o campo não veio. */
const pick = <T>(body: Record<string, unknown>, key: string, current: T): T =>
  Object.prototype.hasOwnProperty.call(body, key) ? (body[key] as T) : current;

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

type Slot = {
  id_barbeiro: number;
  id_servico: number;
  data: string;
  horario_inicial: string;
};

/**
 * Valida um horário para o barbeiro dentro de uma transação: o barbeiro atende o serviço, o serviço termina
 * até as 18:00, o horário ainda não passou e não encosta em outra reserva ativa (considerando a duração
 * dos dois serviços). Trava a agenda do barbeiro naquele dia até o fim da transação, para dois pedidos
 * simultâneos não passarem juntos.
 */
async function assertSlotAvailable(q: Query, slot: Slot, ignoreReservaId = 0): Promise<void> {
  const [svcRows] = await q(
    `SELECT s.tempo_medio
     FROM servicos s
     INNER JOIN barbeiro_especialidade be ON be.id_especialidade = s.id_especialidade
     WHERE s.id_servico = ? AND be.id_barbeiro = ?
     LIMIT 1`,
    [slot.id_servico, slot.id_barbeiro]
  );
  const svc = (svcRows as { tempo_medio: number }[])[0];
  if (!svc) throw new HttpError(422, "Barbeiro nao atende a especialidade deste servico.");

  const start = toMinutes(slot.horario_inicial);
  const duration = svc.tempo_medio * SLOT_MINUTES;
  if (start + duration > CLOSING_MINUTES) {
    throw new HttpError(422, "Este servico terminaria depois das 18:00. Escolha um horario mais cedo.");
  }

  const [pastRows] = await q(
    "SELECT (?::date + ?::time) <= (NOW() AT TIME ZONE ?) AS passado",
    [slot.data, slot.horario_inicial, APP_TIMEZONE]
  );
  if ((pastRows as { passado: boolean }[])[0]?.passado) {
    throw new HttpError(422, "Esse horario ja passou. Escolha um horario futuro.");
  }

  await q("SELECT pg_advisory_xact_lock(?::int, (?::date - DATE '2000-01-01'))", [slot.id_barbeiro, slot.data]);

  const [busyRows] = await q(
    `SELECT 1
     FROM reservas r
     INNER JOIN servicos s ON s.id_servico = r.id_servico
     WHERE r.id_barbeiro = ?
       AND r.data = ?::date
       AND r.cancelado = FALSE
       AND r.id_reserva <> ?
       AND r.horario_inicial < (?::time + make_interval(mins => ?::int))
       AND (r.horario_inicial + make_interval(mins => s.tempo_medio * ?::int)) > ?::time
     LIMIT 1`,
    [slot.id_barbeiro, slot.data, ignoreReservaId, slot.horario_inicial, duration, SLOT_MINUTES, slot.horario_inicial]
  );
  if ((busyRows as unknown[]).length) {
    throw new HttpError(409, "Barbeiro ja possui reserva nesse horario.");
  }
}

// Funcao responsavel por converter erros de dominio e do banco em resposta HTTP nas rotas de reserva.
function sendReservaError(res: Response, err: unknown): Response {
  if (err instanceof HttpError) return res.status(err.status).json({ message: err.message });
  if (isDuplicateError(err)) return res.status(409).json({ message: "Barbeiro ja possui reserva nesse horario." });
  if (isForeignKeyError(err)) {
    return res.status(404).json({ message: "Barbeiro, cliente ou servico nao encontrados." });
  }
  return sendServerError(res, err);
}

router.get("/especialidades", async (_req: Request, res: Response) => {
  try {
    const [rows] = await pool.query(
      `SELECT id_especialidade, nome, descricao
       FROM especialidade
       ORDER BY nome ASC`
    );

    return res.json({ especialidades: rows });
  } catch (err) {
    return sendServerError(res, err);
  }
});

router.get("/barbeiros", async (req: Request, res: Response) => {
  try {
    if (isBarberAdminUser(req.user)) {
      const [rows] = await pool.query(
        `SELECT id_barbeiro, nome, email, telefone,
                TO_CHAR(nascimento, 'YYYY-MM-DD') AS nascimento,
                TO_CHAR(contratacao, 'YYYY-MM-DD') AS contratacao,
                admin, cor
         FROM barbeiros
         ORDER BY nome ASC`
      );

      return res.json({ barbeiros: rows });
    }

    const [rows] = await pool.query(
      `SELECT id_barbeiro, nome, cor
       FROM barbeiros
       ORDER BY nome ASC`
    );

    return res.json({ barbeiros: rows });
  } catch (err) {
    return sendServerError(res, err);
  }
});

router.get("/clientes", async (req: Request, res: Response) => {
  try {
    if (!isBarberAdminUser(req.user)) {
      return res
        .status(403)
        .json({ message: "Apenas barbeiro admin pode acessar clientes." });
    }

    const [rows] = await pool.query(
      `SELECT id_cliente, nome, telefone, email
       FROM clientes
       ORDER BY nome ASC`
    );

    return res.json({ clientes: rows });
  } catch (err) {
    return sendServerError(res, err);
  }
});

router.get("/servicos", async (_req: Request, res: Response) => {
  try {
    const [rows] = await pool.query(
      `SELECT s.id_servico, s.nome, s.descricao, s.valor, s.tempo_medio, s.id_especialidade, e.nome AS especialidade_nome
       FROM servicos s
       LEFT JOIN especialidade e ON e.id_especialidade = s.id_especialidade
       ORDER BY s.nome ASC`
    );

    return res.json({ servicos: rows });
  } catch (err) {
    return sendServerError(res, err);
  }
});

router.get("/barbeiro-especialidades", async (_req: Request, res: Response) => {
  try {
    const [rows] = await pool.query(
      `SELECT
        be.id_barbeiro,
        be.id_especialidade,
        b.nome AS barbeiro_nome,
        e.nome AS especialidade_nome
       FROM barbeiro_especialidade be
       INNER JOIN barbeiros b ON b.id_barbeiro = be.id_barbeiro
       INNER JOIN especialidade e ON e.id_especialidade = be.id_especialidade
       ORDER BY b.nome ASC, e.nome ASC`
    );

    return res.json({ barbeiro_especialidades: rows });
  } catch (err) {
    return sendServerError(res, err);
  }
});

router.get("/horarios-disponiveis", async (req: Request, res: Response) => {
  try {
    const idBarbeiro = Number(req.query.id_barbeiro);
    const { data } = req.query;

    if (!Number.isInteger(idBarbeiro) || idBarbeiro <= 0) {
      return res.status(422).json({ message: "id_barbeiro invalido." });
    }

    if (typeof data !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(data)) {
      return res.status(422).json({ message: "data deve estar no formato YYYY-MM-DD." });
    }

    const [rows] = await pool.query(
      `SELECT
        r.id_reserva,
        TO_CHAR(r.horario_inicial, 'HH24:MI:SS') AS horario_inicial,
        s.tempo_medio AS tempo_medio
       FROM reservas r
       INNER JOIN servicos s ON s.id_servico = r.id_servico
       WHERE r.id_barbeiro = ? AND r.data = ? AND r.cancelado = FALSE
       ORDER BY r.horario_inicial ASC`,
      [idBarbeiro, data]
    );

    return res.json({ reservas: rows });
  } catch (err) {
    return sendServerError(res, err);
  }
});

router.post("/clientes", barberAdminRequired, validate(clienteSchema), async (req: Request, res: Response) => {
  try {
    const { nome, telefone = null, email, senha } = req.body;

    if (await emailInUse(email)) {
      return res.status(409).json({ message: "Email ja cadastrado." });
    }

    const hash = await bcrypt.hash(senha, BCRYPT_SALT_ROUNDS);
    const [result] = await pool.query(
      `INSERT INTO clientes (nome, telefone, email, senha)
       VALUES (?, ?, ?, ?)`,
      [nome, telefone, email, hash]
    );

    const insertResult = result as any;
    return res.status(201).json({
      message: "Cliente criado com sucesso.",
      id_cliente: insertResult.insertId,
    });
  } catch (err) {
    if (isDuplicateError(err)) {
      return res.status(409).json({ message: "Email ja cadastrado." });
    }

    return sendServerError(res, err);
  }
});

router.delete("/clientes/:id", barberAdminRequired, async (req: Request, res: Response) => {
  try {
    const idCliente = parseId(req.params.id);
    if (!idCliente) {
      return res.status(422).json({ message: "Id de cliente invalido." });
    }

    const [result] = await pool.query(
      `DELETE FROM clientes WHERE id_cliente = ?`,
      [idCliente]
    );

    if (!(result as any).affectedRows) {
      return res.status(404).json({ message: "Cliente nao encontrado." });
    }

    await pool.query("DELETE FROM refresh_tokens WHERE user_id = ? AND user_type = 'cliente'", [idCliente]);
    return res.json({ message: "Cliente excluido com sucesso." });
  } catch (err) {
    if (isForeignKeyError(err)) {
      return res.status(409).json({
        message: "Este cliente tem reservas no historico e nao pode ser excluido.",
      });
    }
    return sendServerError(res, err);
  }
});

router.put("/clientes/:id", barberAdminRequired, validate(clienteUpdateSchema), async (req: Request, res: Response) => {
  try {
    const idCliente = parseId(req.params.id);
    if (!idCliente) {
      return res.status(422).json({ message: "Id de cliente invalido." });
    }

    const [foundRows] = await pool.query(
      `SELECT id_cliente, nome, telefone, email, senha
       FROM clientes
       WHERE id_cliente = ?
       LIMIT 1`,
      [idCliente]
    );

    const current = (foundRows as any[])[0];
    if (!current) {
      return res.status(404).json({ message: "Cliente nao encontrado." });
    }

    const next = {
      nome: pick(req.body, "nome", current.nome),
      telefone: pick(req.body, "telefone", current.telefone),
      email: pick(req.body, "email", current.email),
      senha: req.body.senha ? await bcrypt.hash(req.body.senha, BCRYPT_SALT_ROUNDS) : current.senha,
    };

    if (next.email !== current.email && (await emailInUse(next.email, { table: "clientes", id: idCliente }))) {
      return res.status(409).json({ message: "Email ja cadastrado." });
    }

    await pool.query(
      `UPDATE clientes
       SET nome = ?,
           telefone = ?,
           email = ?,
           senha = ?
       WHERE id_cliente = ?`,
      [next.nome, next.telefone, next.email, next.senha, idCliente]
    );

    if (req.body.senha) {
      await pool.query("DELETE FROM refresh_tokens WHERE user_id = ? AND user_type = 'cliente'", [idCliente]);
    }

    return res.json({ message: "Cliente atualizado com sucesso." });
  } catch (err) {
    if (isDuplicateError(err)) {
      return res.status(409).json({ message: "Email ja cadastrado." });
    }

    return sendServerError(res, err);
  }
});

router.post("/barbeiros", barberAdminRequired, validate(barbeiroSchema), async (req: Request, res: Response) => {
  try {
    const {
      nome,
      telefone = null,
      email,
      senha,
      nascimento = null,
      contratacao = null,
      admin = false,
      cor = "#1e88e5",
    } = req.body;

    if (await emailInUse(email)) {
      return res.status(409).json({ message: "Email ja cadastrado." });
    }

    const hash = await bcrypt.hash(senha, BCRYPT_SALT_ROUNDS);

    const [result] = await pool.query(
      `INSERT INTO barbeiros (nome, telefone, email, senha, nascimento, contratacao, admin, cor)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [nome, telefone, email, hash, nascimento, contratacao, admin, cor]
    );

    const insertResult = result as any;
    return res.status(201).json({
      message: "Barbeiro criado com sucesso.",
      id_barbeiro: insertResult.insertId,
    });
  } catch (err) {
    if (isDuplicateError(err)) {
      return res.status(409).json({ message: "Email ja cadastrado." });
    }

    return sendServerError(res, err);
  }
});

router.put("/barbeiros/:id", barberAdminRequired, validate(barbeiroUpdateSchema), async (req: Request, res: Response) => {
  try {
    const idBarbeiro = parseId(req.params.id);
    if (!idBarbeiro) {
      return res.status(422).json({ message: "Id de barbeiro invalido." });
    }

    const [foundRows] = await pool.query(
      `SELECT id_barbeiro, nome, telefone, email, senha,
              TO_CHAR(nascimento, 'YYYY-MM-DD') AS nascimento,
              TO_CHAR(contratacao, 'YYYY-MM-DD') AS contratacao,
              admin, cor
       FROM barbeiros
       WHERE id_barbeiro = ?
       LIMIT 1`,
      [idBarbeiro]
    );

    const current = (foundRows as any[])[0];
    if (!current) {
      return res.status(404).json({ message: "Barbeiro nao encontrado." });
    }

    // o admin não pode tirar o próprio acesso (ficaria sem ninguém para administrar)
    if (Number(req.user?.sub) === idBarbeiro && req.body.admin === false && current.admin) {
      return res.status(422).json({ message: "Voce nao pode remover o seu proprio acesso de admin." });
    }

    const next = {
      nome: pick(req.body, "nome", current.nome),
      telefone: pick(req.body, "telefone", current.telefone),
      email: pick(req.body, "email", current.email),
      senha: req.body.senha ? await bcrypt.hash(req.body.senha, BCRYPT_SALT_ROUNDS) : current.senha,
      nascimento: pick(req.body, "nascimento", current.nascimento),
      contratacao: pick(req.body, "contratacao", current.contratacao),
      admin: pick(req.body, "admin", current.admin),
      cor: pick(req.body, "cor", current.cor),
    };

    if (next.email !== current.email && (await emailInUse(next.email, { table: "barbeiros", id: idBarbeiro }))) {
      return res.status(409).json({ message: "Email ja cadastrado." });
    }

    await pool.query(
      `UPDATE barbeiros
       SET nome = ?,
           telefone = ?,
           email = ?,
           senha = ?,
           nascimento = ?,
           contratacao = ?,
           admin = ?,
           cor = ?
       WHERE id_barbeiro = ?`,
      [
        next.nome,
        next.telefone,
        next.email,
        next.senha,
        next.nascimento,
        next.contratacao,
        next.admin,
        next.cor,
        idBarbeiro,
      ]
    );

    // senha nova ou perda do admin: derruba as sessões abertas dessa conta
    if (req.body.senha || (current.admin && !next.admin)) {
      await pool.query("DELETE FROM refresh_tokens WHERE user_id = ? AND user_type = 'barbeiro'", [idBarbeiro]);
    }

    return res.json({ message: "Barbeiro atualizado com sucesso." });
  } catch (err) {
    if (isDuplicateError(err)) {
      return res.status(409).json({ message: "Email ja cadastrado." });
    }

    return sendServerError(res, err);
  }
});

// Rota responsavel por definir o conjunto completo de especialidades do barbeiro (marca e desmarca de uma vez).
router.put(
  "/barbeiros/:id/especialidades",
  barberAdminRequired,
  validate(especialidadesDoBarbeiroSchema),
  async (req: Request, res: Response) => {
    try {
      const idBarbeiro = parseId(req.params.id);
      if (!idBarbeiro) {
        return res.status(422).json({ message: "Id de barbeiro invalido." });
      }
      const ids: number[] = [...new Set<number>(req.body.especialidades)];

      await pool.transaction(async (q) => {
        await q("DELETE FROM barbeiro_especialidade WHERE id_barbeiro = ? AND NOT (id_especialidade = ANY(?::int[]))", [
          idBarbeiro,
          ids,
        ]);
        for (const idEspecialidade of ids) {
          await q(
            `INSERT INTO barbeiro_especialidade (id_barbeiro, id_especialidade)
             VALUES (?, ?)
             ON CONFLICT DO NOTHING`,
            [idBarbeiro, idEspecialidade]
          );
        }
      });

      return res.json({ message: "Especialidades atualizadas.", especialidades: ids });
    } catch (err) {
      if (isForeignKeyError(err)) {
        return res.status(404).json({ message: "Barbeiro ou especialidade nao encontrados." });
      }
      return sendServerError(res, err);
    }
  }
);

router.delete("/barbeiros/:id", barberAdminRequired, async (req: Request, res: Response) => {
  try {
    const idBarbeiro = parseId(req.params.id);
    if (!idBarbeiro) {
      return res.status(422).json({ message: "Id de barbeiro invalido." });
    }

    if (Number(req.user?.sub) === idBarbeiro) {
      return res.status(422).json({ message: "Voce nao pode excluir a sua propria conta." });
    }

    const [result] = await pool.query(
      `DELETE FROM barbeiros WHERE id_barbeiro = ?`,
      [idBarbeiro]
    );

    if (!(result as any).affectedRows) {
      return res.status(404).json({ message: "Barbeiro nao encontrado." });
    }

    await pool.query("DELETE FROM refresh_tokens WHERE user_id = ? AND user_type = 'barbeiro'", [idBarbeiro]);
    return res.json({ message: "Barbeiro excluido com sucesso." });
  } catch (err) {
    if (isForeignKeyError(err)) {
      return res.status(409).json({
        message: "Este barbeiro tem reservas no historico e nao pode ser excluido.",
      });
    }
    return sendServerError(res, err);
  }
});

router.post("/especialidades", barberAdminRequired, validate(especialidadeSchema), async (req: Request, res: Response) => {
  try {
    const { nome, descricao = null } = req.body;

    const [duplicateRows] = await pool.query(
      `SELECT id_especialidade
       FROM especialidade
       WHERE LOWER(TRIM(nome)) = LOWER(TRIM(?))
       LIMIT 1`,
      [nome]
    );

    if ((duplicateRows as any[]).length) {
      return res.status(409).json({ message: "Especialidade ja cadastrada." });
    }

    const [result] = await pool.query(
      `INSERT INTO especialidade (nome, descricao)
       VALUES (?, ?)`,
      [nome, descricao]
    );

    const insertResult = result as any;
    return res.status(201).json({
      message: "Especialidade criada com sucesso.",
      id_especialidade: insertResult.insertId,
    });
  } catch (err) {
    if (isDuplicateError(err)) {
      return res.status(409).json({ message: "Especialidade ja cadastrada." });
    }
    return sendServerError(res, err);
  }
});

router.delete("/especialidades/:id", barberAdminRequired, async (req: Request, res: Response) => {
  try {
    const idEspecialidade = parseId(req.params.id);
    if (!idEspecialidade) {
      return res.status(422).json({ message: "Id de especialidade invalido." });
    }

    const [result] = await pool.query(
      `DELETE FROM especialidade WHERE id_especialidade = ?`,
      [idEspecialidade]
    );

    if (!(result as any).affectedRows) {
      return res.status(404).json({ message: "Especialidade nao encontrada." });
    }

    return res.json({ message: "Especialidade excluida com sucesso." });
  } catch (err) {
    if (isForeignKeyError(err)) {
      return res.status(409).json({
        message: "Ha servicos nesta especialidade. Exclua ou mova os servicos antes.",
      });
    }
    return sendServerError(res, err);
  }
});

router.post("/servicos", barberAdminRequired, validate(servicoSchema), async (req: Request, res: Response) => {
  try {
    const {
      nome,
      descricao = null,
      valor,
      tempo_medio,
      id_especialidade,
    } = req.body;

    const [result] = await pool.query(
      `INSERT INTO servicos (nome, descricao, valor, tempo_medio, id_especialidade)
       VALUES (?, ?, ?, ?, ?)`,
      [nome, descricao, valor, tempo_medio, id_especialidade]
    );

    const insertResult = result as any;
    return res.status(201).json({
      message: "Servico criado com sucesso.",
      id_servico: insertResult.insertId,
    });
  } catch (err) {
    if (isForeignKeyError(err)) {
      return res.status(404).json({ message: "Especialidade nao encontrada." });
    }
    if (isDuplicateError(err)) {
      return res.status(409).json({ message: "Ja existe um servico com esse nome." });
    }

    return sendServerError(res, err);
  }
});

router.put("/servicos/:id", barberAdminRequired, validate(servicoUpdateSchema), async (req: Request, res: Response) => {
  try {
    const idServico = parseId(req.params.id);
    if (!idServico) {
      return res.status(422).json({ message: "Id de servico invalido." });
    }

    const [foundRows] = await pool.query(
      `SELECT id_servico, nome, descricao, valor, tempo_medio, id_especialidade
       FROM servicos
       WHERE id_servico = ?
       LIMIT 1`,
      [idServico]
    );

    const current = (foundRows as any[])[0];
    if (!current) {
      return res.status(404).json({ message: "Servico nao encontrado." });
    }

    const next = {
      nome: pick(req.body, "nome", current.nome),
      descricao: pick(req.body, "descricao", current.descricao),
      valor: pick(req.body, "valor", current.valor),
      tempo_medio: pick(req.body, "tempo_medio", current.tempo_medio),
      id_especialidade: pick(req.body, "id_especialidade", current.id_especialidade),
    };

    await pool.query(
      `UPDATE servicos
       SET nome = ?,
           descricao = ?,
           valor = ?,
           tempo_medio = ?,
           id_especialidade = ?
       WHERE id_servico = ?`,
      [next.nome, next.descricao, next.valor, next.tempo_medio, next.id_especialidade, idServico]
    );

    return res.json({ message: "Servico atualizado com sucesso." });
  } catch (err) {
    if (isForeignKeyError(err)) {
      return res.status(404).json({ message: "Especialidade nao encontrada." });
    }
    if (isDuplicateError(err)) {
      return res.status(409).json({ message: "Ja existe um servico com esse nome." });
    }

    return sendServerError(res, err);
  }
});

router.delete("/servicos/:id", barberAdminRequired, async (req: Request, res: Response) => {
  try {
    const idServico = parseId(req.params.id);
    if (!idServico) {
      return res.status(422).json({ message: "Id de servico invalido." });
    }

    const [result] = await pool.query(
      `DELETE FROM servicos WHERE id_servico = ?`,
      [idServico]
    );

    if (!(result as any).affectedRows) {
      return res.status(404).json({ message: "Servico nao encontrado." });
    }

    return res.json({ message: "Servico excluido com sucesso." });
  } catch (err) {
    if (isForeignKeyError(err)) {
      return res.status(409).json({
        message: "Este servico tem reservas no historico e nao pode ser excluido.",
      });
    }
    return sendServerError(res, err);
  }
});

router.post("/barbeiro-especialidades", barberAdminRequired, validate(barbeiroEspecialidadeSchema), async (req: Request, res: Response) => {
  try {
    const { id_barbeiro, id_especialidade } = req.body;

    await pool.query(
      `INSERT INTO barbeiro_especialidade (id_barbeiro, id_especialidade)
       VALUES (?, ?)`,
      [id_barbeiro, id_especialidade]
    );

    return res.status(201).json({
      message: "Vinculo barbeiro-especialidade criado com sucesso.",
      id_barbeiro,
      id_especialidade,
    });
  } catch (err) {
    if (isDuplicateError(err)) {
      return res.status(409).json({ message: "Vinculo ja existe." });
    }

    if (isForeignKeyError(err)) {
      return res
        .status(404)
        .json({ message: "Barbeiro ou especialidade nao encontrados." });
    }

    return sendServerError(res, err);
  }
});

router.post("/reservas", validate(reservaSchema), async (req: Request, res: Response) => {
  try {
    const { id_barbeiro, id_cliente, id_servico, data, horario_inicial } = req.body;

    if (req.user?.role === "cliente" && Number(req.user.sub) !== id_cliente) {
      return res.status(403).json({
        message: "Cliente pode criar reservas apenas para si.",
      });
    }

    if (isBarberNonAdminUser(req.user) && Number(req.user!.sub) !== id_barbeiro) {
      return res.status(403).json({
        message: "Barbeiro pode criar reservas apenas na propria agenda.",
      });
    }

    const idReserva = await pool.transaction(async (q) => {
      await assertSlotAvailable(q, { id_barbeiro, id_servico, data, horario_inicial });
      const [result] = await q(
        `INSERT INTO reservas (id_barbeiro, id_cliente, id_servico, data, horario_inicial)
         VALUES (?, ?, ?, ?, ?)`,
        [id_barbeiro, id_cliente, id_servico, data, horario_inicial]
      );
      return (result as any).insertId;
    });

    return res.status(201).json({
      message: "Reserva criada com sucesso.",
      id_reserva: idReserva,
    });
  } catch (err) {
    return sendReservaError(res, err);
  }
});

router.get("/reservas", async (req: Request, res: Response) => {
  try {
    const { weekStart, includeCanceled } = req.query;
    const params: any[] = [];

    const includeCanceledParam = Array.isArray(includeCanceled)
      ? includeCanceled[0]
      : includeCanceled;
    const includeCanceledBool = String(includeCanceledParam || "").toLowerCase() === "true";

    let where = "WHERE 1=1";

    if (weekStart) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(weekStart))) {
        return res
          .status(422)
          .json({ message: "weekStart deve estar no formato YYYY-MM-DD." });
      }

      where += " AND r.data BETWEEN ?::date AND (?::date + INTERVAL '6 days')::date";
      params.push(weekStart, weekStart);
    }

    if (req.user?.role === "cliente") {
      where += " AND r.id_cliente = ?";
      params.push(Number(req.user.sub));
    }

    if (req.user?.role === "barbeiro" && req.user?.admin !== true) {
      where += " AND r.id_barbeiro = ?";
      params.push(Number(req.user.sub));
    }

    if (!includeCanceledBool) {
      where += " AND r.cancelado = FALSE";
    }

    const [rows] = await pool.query(
      `SELECT
        r.id_reserva,
        r.id_barbeiro,
        r.id_cliente,
        r.id_servico,
        TO_CHAR(r.data, 'YYYY-MM-DD') AS data,
        TO_CHAR(r.horario_inicial, 'HH24:MI:SS') AS horario_inicial,
        r.cancelado AS cancelado,
        b.nome AS barbeiro_nome,
        b.cor AS barbeiro_cor,
        c.nome AS cliente_nome,
        s.nome AS servico_nome,
        s.tempo_medio AS tempo_medio
       FROM reservas r
       INNER JOIN barbeiros b ON b.id_barbeiro = r.id_barbeiro
       INNER JOIN clientes c ON c.id_cliente = r.id_cliente
       INNER JOIN servicos s ON s.id_servico = r.id_servico
       ${where}
       ORDER BY r.data ASC, r.horario_inicial ASC`,
      params
    );

    return res.json({ reservas: rows });
  } catch (err) {
    return sendServerError(res, err);
  }
});

router.put("/reservas/:id", validate(reservaUpdateSchema), async (req: Request, res: Response) => {
  try {
    const idReserva = parseId(req.params.id);
    if (!idReserva) {
      return res.status(422).json({ message: "Id de reserva inválido." });
    }

    await pool.transaction(async (q) => {
      const [foundRows] = await q(
        `SELECT id_reserva, id_barbeiro, id_cliente, id_servico, cancelado,
                TO_CHAR(data, 'YYYY-MM-DD') AS data,
                TO_CHAR(horario_inicial, 'HH24:MI:SS') AS horario_inicial,
                (data + horario_inicial) <= (NOW() AT TIME ZONE ?) AS iniciada
         FROM reservas
         WHERE id_reserva = ?
         LIMIT 1
         FOR UPDATE`,
        [APP_TIMEZONE, idReserva]
      );

      const current = (foundRows as any[])[0];
      if (!current) throw new HttpError(404, "Reserva não encontrada.");

      if (req.user?.role === "cliente" && Number(req.user.sub) !== Number(current.id_cliente)) {
        throw new HttpError(403, "Cliente pode alterar apenas suas próprias reservas.");
      }
      if (isBarberNonAdminUser(req.user) && Number(req.user!.sub) !== Number(current.id_barbeiro)) {
        throw new HttpError(403, "Barbeiro pode alterar apenas as próprias reservas.");
      }
      if (current.cancelado) throw new HttpError(422, "Reserva cancelada não pode ser alterada.");
      if (current.iniciada) throw new HttpError(422, "A reserva já iniciou e não pode ser editada.");

      const next = {
        id_barbeiro: req.body.id_barbeiro ?? Number(current.id_barbeiro),
        id_cliente: req.body.id_cliente ?? Number(current.id_cliente),
        id_servico: req.body.id_servico ?? Number(current.id_servico),
        data: req.body.data ?? current.data,
        horario_inicial: req.body.horario_inicial ?? current.horario_inicial,
      };

      if (req.user?.role === "cliente" && Number(req.user.sub) !== next.id_cliente) {
        throw new HttpError(403, "Cliente não pode transferir reserva para outro cliente.");
      }
      if (isBarberNonAdminUser(req.user) && Number(req.user!.sub) !== next.id_barbeiro) {
        throw new HttpError(403, "Barbeiro não pode transferir reserva para outro barbeiro.");
      }

      await assertSlotAvailable(q, next, idReserva);

      await q(
        `UPDATE reservas
         SET id_barbeiro = ?,
             id_cliente = ?,
             id_servico = ?,
             data = ?,
             horario_inicial = ?
         WHERE id_reserva = ?`,
        [next.id_barbeiro, next.id_cliente, next.id_servico, next.data, next.horario_inicial, idReserva]
      );
    });

    return res.json({ message: "Reserva atualizada com sucesso." });
  } catch (err) {
    return sendReservaError(res, err);
  }
});

router.delete("/reservas/:id", async (req: Request, res: Response) => {
  try {
    const idReserva = parseId(req.params.id);
    if (!idReserva) {
      return res.status(422).json({ message: "Id de reserva inválido." });
    }

    const [foundRows] = await pool.query(
      `SELECT
         id_reserva,
         id_barbeiro,
         id_cliente,
         cancelado,
         (data + horario_inicial) - (NOW() AT TIME ZONE ?) < INTERVAL '2 hours' AS menos_de_2h
       FROM reservas
       WHERE id_reserva = ?
       LIMIT 1`,
      [APP_TIMEZONE, idReserva]
    );

    const reserva = (foundRows as any[])[0];
    if (!reserva) {
      return res.status(404).json({ message: "Reserva não encontrada." });
    }

    if (req.user?.role === "cliente" && Number(req.user.sub) !== Number(reserva.id_cliente)) {
      return res
        .status(403)
        .json({
          message: "Cliente pode excluir apenas suas próprias reservas.",
        });
    }

    if (isBarberNonAdminUser(req.user) && Number(req.user!.sub) !== Number(reserva.id_barbeiro)) {
      return res
        .status(403)
        .json({
          message: "Barbeiro pode excluir apenas as próprias reservas.",
        });
    }

    if (reserva.cancelado) {
      return res.status(422).json({ message: "Reserva já está cancelada." });
    }

    if (req.user?.role === "cliente" && reserva.menos_de_2h) {
      return res.status(422).json({
        message: "Cancelamento permitido apenas até 2 horas antes do horário da reserva.",
      });
    }

    await pool.query(
      "UPDATE reservas SET cancelado = TRUE WHERE id_reserva = ?",
      [idReserva]
    );

    return res.json({ message: "Reserva cancelada com sucesso." });
  } catch (err) {
    return sendServerError(res, err);
  }
});

export default router;
