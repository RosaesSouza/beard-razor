import { Router, Request, Response } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { pool } from "../bd";
import { IS_PROD, JWT_EXPIRES_IN, JWT_SECRET } from "../config";
import { authRequired } from "../middlewares/auth";
import { sendServerError, isDuplicateError } from "../utils/httpErrors";
import { emailInUse, emailSchema, senhaForteSchema, telefoneSchema, validate } from "../utils/validation";

const router = Router();

const BCRYPT_SALT_ROUNDS = Number(process.env.BCRYPT_SALT_ROUNDS || 12);

const loginLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { message: "Muitas tentativas de login. Tente novamente em 10 minutos." },
  skipSuccessfulRequests: true,
});

const refreshLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { message: "Muitas requisições de refresh. Tente novamente em breve." },
});

const registerLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { message: "Muitas tentativas de cadastro. Tente novamente em alguns minutos." },
  skipSuccessfulRequests: true,
});

/** Troca de email/senha no perfil: errar a senha atual conta como tentativa de login. */
const profileLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { message: "Muitas tentativas. Tente novamente em alguns minutos." },
  skipSuccessfulRequests: true,
});

const loginSchema = z
  .object({
    email: emailSchema.optional(),
    usuario: emailSchema.optional(),
    tipo: z.enum(["cliente", "barbeiro"]).optional(),
    senha: z
      .string()
      .min(6, { message: "Senha deve ter pelo menos 6 caracteres." })
      .max(128, { message: "Senha muito longa." }),
  })
  .refine((data) => !!(data.email || data.usuario), {
    message: "Email é obrigatório.",
    path: ["email"],
  });

const registerClienteSchema = z.object({
  nome: z
    .string()
    .trim()
    .min(2, { message: "Nome deve ter pelo menos 2 caracteres." })
    .max(100, { message: "Nome muito longo." }),
  email: emailSchema,
  telefone: telefoneSchema.optional(),
  senha: senhaForteSchema,
});

const profileUpdateSchema = z
  .object({
    nome: z
      .string()
      .trim()
      .min(2, { message: "Nome deve ter pelo menos 2 caracteres." })
      .max(100, { message: "Nome muito longo." })
      .optional(),
    email: emailSchema.optional(),
    telefone: telefoneSchema.optional(),
    senha: senhaForteSchema.optional(),
    /** obrigatória para trocar email ou senha */
    senha_atual: z.string().max(128).optional(),
  })
  .refine((data) => Object.keys(data).some((k) => k !== "senha_atual"), {
    message: "Informe ao menos um campo para atualizar.",
  });

const COOKIE_OPTS = {
  httpOnly: true,
  secure: IS_PROD,
  sameSite: (IS_PROD ? "none" : "lax") as "none" | "lax",
  path: "/",
  maxAge: 7 * 24 * 60 * 60 * 1000,
};

const REFRESH_MS = 7 * 24 * 60 * 60 * 1000;

/** Hash bcrypt de uma senha qualquer: compara contra ele quando o email não existe, para o tempo de resposta não revelar contas. */
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString("hex"), BCRYPT_SALT_ROUNDS);

// Funcao responsavel por gerar o hash SHA-256 usado para armazenar e comparar refresh tokens sem persistir o token bruto no banco.
function sha256(str: string): string {
  return crypto.createHash("sha256").update(str).digest("hex");
}

type Role = "cliente" | "barbeiro";

interface UserPayload {
  id: number;
  role: Role;
  name: string;
  email: string;
  admin?: boolean;
}

// Funcao responsavel por assinar e retornar um access token JWT com os dados de identidade e permissao do usuario.
function issueAccessToken(user: UserPayload): string {
  return jwt.sign(
    {
      sub: user.id,
      role: user.role,
      name: user.name,
      email: user.email,
      admin: !!user.admin,
    },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN, algorithm: "HS256" } as jwt.SignOptions
  );
}

async function issueRefreshToken(userId: number, userType: Role): Promise<string> {
  const raw = crypto.randomBytes(40).toString("hex");
  const hash = sha256(raw);
  const expiresAt = new Date(Date.now() + REFRESH_MS);
  await pool.query(
    "INSERT INTO refresh_tokens (user_id, user_type, token_hash, expires_at) VALUES (?, ?, ?, ?)",
    [userId, userType, hash, expiresAt]
  );
  return raw;
}

const tableOf = (role: Role) =>
  role === "cliente"
    ? ({ table: "clientes", idColumn: "id_cliente" } as const)
    : ({ table: "barbeiros", idColumn: "id_barbeiro" } as const);

const profileSql = (role: Role) =>
  role === "cliente"
    ? `SELECT id_cliente AS id, nome AS name, email, telefone, senha AS password_hash, 'cliente' AS role, FALSE AS admin
       FROM clientes WHERE id_cliente = ? LIMIT 1`
    : `SELECT id_barbeiro AS id, nome AS name, email, telefone, senha AS password_hash, 'barbeiro' AS role, admin
       FROM barbeiros WHERE id_barbeiro = ? LIMIT 1`;

const publicUser = (u: any) => ({
  id: u.id,
  role: u.role,
  name: u.name,
  email: u.email,
  telefone: u.telefone,
  admin: !!u.admin,
});

// Rota responsavel por cadastrar cliente, validar email unico entre tabelas, emitir tokens e abrir sessao com cookie httpOnly.
router.post(
  "/register-cliente",
  registerLimiter,
  validate(registerClienteSchema),
  async (req: Request, res: Response) => {
    try {
      const { nome, email, telefone = null, senha } = req.body;

      if (await emailInUse(email)) {
        return res.status(409).json({ message: "Email já cadastrado." });
      }

      const hash = await bcrypt.hash(senha, BCRYPT_SALT_ROUNDS);
      const [result] = await pool.query(
        `INSERT INTO clientes (nome, telefone, email, senha)
         VALUES (?, ?, ?, ?)`,
        [nome, telefone, email, hash]
      );

      const insertResult = result as any;
      const user: UserPayload = {
        id: insertResult.insertId,
        role: "cliente",
        name: nome,
        email,
        admin: false,
      };

      const accessToken = issueAccessToken(user);
      const refreshToken = await issueRefreshToken(user.id, user.role);

      res.cookie("refreshToken", refreshToken, COOKIE_OPTS);
      return res.status(201).json({
        accessToken,
        user,
        message: "Cadastro realizado com sucesso.",
      });
    } catch (e) {
      if (isDuplicateError(e)) {
        return res.status(409).json({ message: "Email já cadastrado." });
      }
      return sendServerError(res, e);
    }
  }
);

// Rota responsavel por autenticar cliente/barbeiro, validar senha e entregar novos tokens de acesso e refresh.
router.post(
  "/login",
  loginLimiter,
  validate(loginSchema),
  async (req: Request, res: Response) => {
    try {
      const { email, usuario, senha, tipo } = req.body;
      const loginEmail: string = email || usuario;

      const cliente = `
        SELECT id_cliente AS id, nome AS name, email, senha AS password_hash, 'cliente' AS role, FALSE AS admin
        FROM clientes
        WHERE LOWER(email) = ?`;
      const barbeiro = `
        SELECT id_barbeiro AS id, nome AS name, email, senha AS password_hash, 'barbeiro' AS role, admin
        FROM barbeiros
        WHERE LOWER(email) = ?`;

      const [sql, params] =
        tipo === "cliente"
          ? [`${cliente} LIMIT 1`, [loginEmail]]
          : tipo === "barbeiro"
            ? [`${barbeiro} LIMIT 1`, [loginEmail]]
            : [`${cliente} UNION ALL ${barbeiro} LIMIT 1`, [loginEmail, loginEmail]];

      const [rows] = await pool.query(sql, params);
      const user = (rows as any[])[0];

      const ok = await bcrypt.compare(senha, user?.password_hash ?? DUMMY_HASH);
      if (!user || !ok) {
        return res.status(401).json({ message: "Credenciais inválidas." });
      }

      const accessToken = issueAccessToken(user);
      const refreshToken = await issueRefreshToken(user.id, user.role);

      res.cookie("refreshToken", refreshToken, COOKIE_OPTS);
      return res.json({
        accessToken,
        user: {
          id: user.id,
          role: user.role,
          name: user.name,
          email: user.email,
          admin: !!user.admin,
        },
      });
    } catch (e) {
      return sendServerError(res, e);
    }
  }
);

// Rota responsavel por trocar refresh token valido por um novo par de tokens, aplicando rotacao de refresh token por seguranca.
router.post(
  "/refresh",
  refreshLimiter,
  async (req: Request, res: Response) => {
    try {
      const raw = req.cookies?.refreshToken;
      if (!raw)
        return res.status(401).json({ message: "Refresh token ausente." });

      const hash = sha256(raw);
      const [rows] = await pool.query(
        `SELECT rt.id, rt.user_id, rt.user_type, rt.expires_at,
                c.nome AS cliente_nome, c.email AS cliente_email,
                b.nome AS barbeiro_nome, b.email AS barbeiro_email, b.admin AS barbeiro_admin
         FROM refresh_tokens rt
         LEFT JOIN clientes c
           ON rt.user_type = 'cliente' AND c.id_cliente = rt.user_id
         LEFT JOIN barbeiros b
           ON rt.user_type = 'barbeiro' AND b.id_barbeiro = rt.user_id
         WHERE rt.token_hash = ? LIMIT 1`,
        [hash]
      );

      const tokenRows = rows as any[];
      if (
        !tokenRows.length ||
        new Date(tokenRows[0].expires_at) < new Date()
      ) {
        res.clearCookie("refreshToken", COOKIE_OPTS);
        return res
          .status(401)
          .json({ message: "Refresh token inválido ou expirado." });
      }

      const row = tokenRows[0];
      const user: UserPayload = {
        id: row.user_id,
        role: row.user_type,
        name:
          row.user_type === "cliente" ? row.cliente_nome : row.barbeiro_nome,
        email:
          row.user_type === "cliente" ? row.cliente_email : row.barbeiro_email,
        admin:
          row.user_type === "barbeiro" ? !!row.barbeiro_admin : false,
      };

      if (!user.name || !user.email) {
        res.clearCookie("refreshToken", COOKIE_OPTS);
        return res
          .status(401)
          .json({ message: "Refresh token inválido ou expirado." });
      }

      await pool.query("DELETE FROM refresh_tokens WHERE id = ?", [row.id]);
      const accessToken = issueAccessToken(user);
      const newRefreshToken = await issueRefreshToken(user.id, user.role);

      res.cookie("refreshToken", newRefreshToken, COOKIE_OPTS);
      return res.json({ accessToken, user });
    } catch (e) {
      return sendServerError(res, e);
    }
  }
);

// Rota responsavel por encerrar a sessao removendo o refresh token do banco e limpando o cookie no navegador.
router.post("/logout", async (req: Request, res: Response) => {
  try {
    const raw = req.cookies?.refreshToken;
    if (raw) {
      const hash = sha256(raw);
      await pool.query(
        "DELETE FROM refresh_tokens WHERE token_hash = ?",
        [hash]
      );
    }
    res.clearCookie("refreshToken", COOKIE_OPTS);
    return res.json({ message: "Logout realizado." });
  } catch (e) {
    return sendServerError(res, e);
  }
});

// Rota responsavel por retornar o perfil do usuario autenticado com base no papel presente no token JWT.
router.get("/me", authRequired, async (req: Request, res: Response) => {
  try {
    const userId = Number(req.user?.sub);
    const role = req.user?.role;

    if (!userId || (role !== "cliente" && role !== "barbeiro")) {
      return res
        .status(401)
        .json({ message: "Token inválido ou expirado." });
    }

    const [rows] = await pool.query(profileSql(role), [userId]);
    const user = (rows as any[])[0];
    if (!user) {
      return res.status(404).json({ message: "Usuário não encontrado." });
    }

    return res.json({ user: publicUser(user) });
  } catch (e) {
    return sendServerError(res, e);
  }
});

// Rota responsavel por atualizar o perfil do usuario autenticado. Trocar email ou senha exige a senha atual;
// trocar a senha desconecta os outros aparelhos (apaga os refresh tokens) e reabre a sessao deste.
router.put(
  "/me",
  authRequired,
  profileLimiter,
  validate(profileUpdateSchema),
  async (req: Request, res: Response) => {
    try {
      const userId = Number(req.user?.sub);
      const role = req.user?.role;

      if (!userId || (role !== "cliente" && role !== "barbeiro")) {
        return res
          .status(401)
          .json({ message: "Token inválido ou expirado." });
      }

      const [currentRows] = await pool.query(profileSql(role), [userId]);
      const current = (currentRows as any[])[0];
      if (!current) {
        return res.status(404).json({ message: "Usuário não encontrado." });
      }

      const { nome, email, telefone, senha, senha_atual } = req.body;
      const changesEmail = email !== undefined && email !== String(current.email).toLowerCase();
      const changesPassword = senha !== undefined;

      if (changesEmail || changesPassword) {
        const ok = !!senha_atual && (await bcrypt.compare(senha_atual, current.password_hash));
        if (!ok) {
          return res.status(403).json({ message: "Senha atual incorreta. Ela é necessária para trocar email ou senha." });
        }
      }

      const { table, idColumn } = tableOf(role);
      if (changesEmail && (await emailInUse(email, { table, id: userId }))) {
        return res.status(409).json({ message: "Email já cadastrado." });
      }

      const updates: string[] = [];
      const params: any[] = [];
      if (nome !== undefined) {
        updates.push("nome = ?");
        params.push(nome);
      }
      if (email !== undefined) {
        updates.push("email = ?");
        params.push(email);
      }
      if (telefone !== undefined) {
        updates.push("telefone = ?");
        params.push(telefone);
      }
      if (changesPassword) {
        updates.push("senha = ?");
        params.push(await bcrypt.hash(senha, BCRYPT_SALT_ROUNDS));
      }

      if (updates.length) {
        params.push(userId);
        await pool.query(`UPDATE ${table} SET ${updates.join(", ")} WHERE ${idColumn} = ?`, params);
      }

      if (changesPassword) {
        await pool.query("DELETE FROM refresh_tokens WHERE user_id = ? AND user_type = ?", [userId, role]);
        res.cookie("refreshToken", await issueRefreshToken(userId, role), COOKIE_OPTS);
      }

      const [rows] = await pool.query(profileSql(role), [userId]);
      const user = (rows as any[])[0];

      return res.json({
        message: changesPassword
          ? "Dados atualizados. Os outros aparelhos foram desconectados."
          : "Dados atualizados com sucesso.",
        accessToken: issueAccessToken(user),
        user: publicUser(user),
      });
    } catch (e) {
      if (isDuplicateError(e)) {
        return res.status(409).json({ message: "Email já cadastrado." });
      }

      return sendServerError(res, e);
    }
  }
);

export default router;
