# App PWA - Beard & Razor

Monorepo com dois projetos:

- back: API Node.js (Express + PostgreSQL) em TypeScript
- front: aplicação React (Vite) com suporte a PWA, usando TSX

## Estrutura

- back: API, autenticação, regras de negócio e seed
- front: interface web, autenticação em sessão e CRUDs
- back/db/init.sql: criação inicial das tabelas

## Diagrama da Arquitetura

```mermaid
flowchart LR
		U[Usuario] --> F[Front - React/Vite PWA]
		F -->|HTTP /auth/* e /inserts/*| B[Back - Express API]
		B -->|SQL| D[(PostgreSQL)]

		subgraph Auth[Fluxo de Autenticacao]
			F -->|login| B
			B -->|access token + refresh cookie| F
			F -->|refresh de sessao| B
		end

		subgraph Agenda[Fluxo de Agendamentos]
			F -->|listar/criar/editar reservas| B
			B -->|clientes, barbeiros, servicos, reservas| D
		end
```

## Diagrama de Permissoes por Perfil

```mermaid
flowchart TD
	A[Usuario autenticado] --> R{Perfil}

	R --> C[Cliente]
	R --> B[Barbeiro]
	R --> D[Admin]

	C --> C1[Agendar servico]
	C --> C2[Ver historico]
	C --> C3[Editar propria conta]

	B --> B1[Ver agenda]
	B --> B2[Atualizar status de reservas]
	B --> B3[Editar propria conta]

	D --> D1[CRUD de clientes]
	D --> D2[CRUD de barbeiros]
	D --> D3[CRUD de especialidades]
	D --> D4[CRUD de servicos]
	D --> D5[Gestao completa de reservas]
```

## Diagrama de Entidades

![Diagrama de Entidades](./diagrama_entidades.png)

## Pré-requisitos

- Node.js 20+
- Docker Desktop (recomendado para subir o PostgreSQL local)

## Rodando em desenvolvimento

### 1) Backend

Em um terminal:

1. cd back
2. npm install
3. npm run setup
4. npm run db:up
5. npm run dev

API padrão:

- http://localhost:3001

### 2) Frontend

Em outro terminal:

1. cd front
2. npm install
3. npm run dev

Vite em porta disponível (ex.: 5173, 5174, 5175...).

## Docker local

### Backend + banco

1. cd back
2. npm run docker:up

Obs.: esse comando ja executa setup e seed automaticamente.

- API: http://localhost:3001
- PostgreSQL: localhost:5432

### Frontend

1. cd front
2. docker compose up -d --build

- Frontend (Nginx): http://localhost:8080

### Encerrar

- cd back && npm run docker:down
- cd front && docker compose down

## Produção (VPS com Nginx Proxy Manager)

Roda atrás do Nginx Proxy Manager que já existe na VPS (rede docker `proxy`). O NPM cuida do HTTPS; o container `beard-razor-web` (Caddy) serve o front e repassa `/auth` e `/inserts` para a API no mesmo domínio. A API usa um Postgres que já roda na VPS (banco e usuário próprios, na rede `DB_NETWORK`) e cria as tabelas sozinha ao subir.

Banco e usuário no Postgres existente (a senha é lida do `deploy/.env`, não aparece na tela):

```bash
git clone https://github.com/RosaesSouza/beard-razor.git /opt/beard-razor && cd /opt/beard-razor
cp deploy/.env.example deploy/.env && chmod 600 deploy/.env   # preencha (segredos: openssl rand -hex 32)

PG=<container do postgres>   # docker ps --format '{{.Names}}' | grep postgres
docker exec -i -e PW="$(grep '^DB_PASS=' deploy/.env | cut -d= -f2)" "$PG" psql -U postgres -v ON_ERROR_STOP=1 <<'SQL'
\getenv pw PW
CREATE ROLE barbearia LOGIN PASSWORD :'pw';
CREATE DATABASE barbearia OWNER barbearia;
REVOKE CONNECT ON DATABASE barbearia FROM PUBLIC;
SQL

docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build
```

No Nginx Proxy Manager, crie um Proxy Host para o domínio: scheme `http`, forward hostname `beard-razor-web`, porta `80`, com SSL (Let's Encrypt) e "Force SSL".

O seed não roda em produção. Crie o primeiro admin (a senha não fica no histórico do shell):

```bash
read -rs -p "Senha do admin: " S; echo
docker compose -f deploy/docker-compose.yml --env-file deploy/.env exec -e ADMIN_NOME="Seu Nome" -e ADMIN_EMAIL="voce@exemplo.com" -e ADMIN_SENHA="$S" api npm run create-admin
unset S
```

Cadastrar especialidades, serviços e barbeiros de uma vez: copie `deploy/dados.exemplo.json`, edite e rode (pode repetir; atualiza pelo nome e não duplica). Barbeiros novos ganham uma senha aleatória, mostrada só no final:

```bash
cd /opt/beard-razor/deploy
cp dados.exemplo.json dados.json && nano dados.json
docker compose exec -T api npm run -s popular < dados.json
```

Atualizar: `git pull` e o mesmo `docker compose ... up -d --build`. A API ajusta o banco sozinha ao subir.

## Observações 

- Tomei liberdade de criar uma categoria de serviços, com caracteristicas mais especificas como valor e tempo médio, que se liga a especialidades que por sua vez se liga aos barbeiros. Isso faz com que a lógica inicial seja mantida, o barbeiro só pode ser selcionado se for especialista na área daquele serviço, mas se aproxime mais do mundo real.

- O tempo médio de atendimento foi setado para 30 minutos, como solicitado, mas existem outras opções na página de cadastro.

- O calendário do admin mostra todos atendimentos que não estejam cancelados, cada barbeiro tem uma cor especifica no calendário, para facilitar a identificação, esta cor é selecionada no momento do cadastro do barbeiro. Para ter mais informações sobre a reserva ou edita-la, basta clicar sobre ela.