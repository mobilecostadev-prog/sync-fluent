# sync-fluent

Exporta o dicionário do Fluent (tabelas `ss*`) de um PostgreSQL de origem para um PostgreSQL de destino (local ou Supabase) e cria os objetos físicos definidos para as tabelas de sistema `ss009.table_sys = 1, status = 0, view = 0`, seguindo o fluxo do motor Delphi (`CFImportCatalogService.pas` / `Utils`).

- **Stack**: TypeScript (ESM, Node 22+), `pg` + `pg-copy-streams` (DDL/COPY), Prisma + SQLite local (histórico de execuções e log detalhado), `@supabase/supabase-js` (checagem REST opcional), `commander`, `zod`, `dotenv`.
- **Escopo**: exportação do dicionário + criação dos objetos físicos do escopo alvo. Não exporta dados de tabelas de negócio (`ss009.export = 1`).

## Requisitos

- Node.js 22+ (testado com Node 24).
- Acesso ao PostgreSQL de origem (ex.: Fluent local `localhost:5432/fluent`) com permissão de leitura nas tabelas `ss*`.
- Acesso ao PostgreSQL de destino (local ou Supabase). No Supabase use a URL do **session pooler (porta 5432)**, não o transaction pooler (6543), pois o motor executa DDL e `COPY` em sessão.
- Prisma/Supabase REST não executam DDL arbitrário; por isso o acesso ao banco é feito via `pg`.

## Instalação

```powershell
cd D:\dev\git\mobilecosta\app\sync-fluent
npm install            # também roda `prisma generate`
copy .env.example .env # ajuste SOURCE_DATABASE_URL e DEST_DATABASE_URL
npm run db:setup       # `prisma generate` + `prisma db push` (cria data/sync-fluent.db)
```

O SQLite local (`data/sync-fluent.db`, configurável em `SYNC_FLUENT_SQLITE_URL`) guarda apenas o histórico (`Run`/`Event`) e o log SQL de cada objeto. O banco `fluent_sync` citado em projetos antigos não é usado.

## Configuração (`.env`)

| Variável | Descrição |
|---|---|
| `SOURCE_DATABASE_URL` | PostgreSQL de origem. Alias legado aceito: `SUPABASE_SOURCE_URL`. |
| `DEST_DATABASE_URL` | PostgreSQL de destino. Aliases aceitos: `TARGET_DATABASE_URL`, `SUPABASE_DEST_URL`. |
| `APP_COMPANY` | Código da empresa com 4 caracteres (padrão `0000`). Gera o sufixo compartilhado `<empresa>000` (ex.: `0000000`). |
| `APP_BRANCH` | Filial em 3 dígitos (padrão `001`). Gera o sufixo exclusivo `<empresa><filial>` (ex.: `0000001`). |
| `APP_ROLE` | Opcional. Quando informado, adiciona `GRANT ALL ON TABLE ... TO GROUP <role>` nas tabelas criadas. Vazio = sem grants (recomendado no Supabase). |
| `APP_TABLESPACE_TABLES` / `APP_TABLESPACE_INDEX` / `APP_TABLESPACE_UNIQUE` | Opcionais. Cláusulas `TABLESPACE` para tabelas, índices e PK/UNIQUE. Vazio = omitido. |
| `DICTIONARY_TABLES` | Opcional. Lista separada por vírgulas das tabelas do dicionário a exportar. Padrão: 20 tabelas — as 15 usadas pelo motor (`ss068, ss086, ss085, ss036, ss009, ss023, ss119, ss120, ss012, ss013, ss121, ss032, ss062, ss006, ss128`) mais as 5 tabelas de sistema referenciadas por FKs delas (`ss018, ss034, ss035, ss056, ss057`), fechando a dependência referencial do dicionário. |
| `APPLY_ROUTINES` | `true`/`false` (padrão `false`). Equivale a `--with-routines`. |
| `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` (ou `SUPABASE_ANON_KEY`) | Opcionais. Quando ambos existem, `check` faz uma chamada REST de sanidade (somente leitura). |
| `SYNC_FLUENT_SQLITE_URL` | URL SQLite local do Prisma (padrão `file:../data/sync-fluent.db`). |
| `LOG_LEVEL` | `debug` (mostra também o SQL de cada objeto e o SQL planejado no dry-run), `info` (padrão: mostra cada operação executada no console — tabela do dicionário exportada, objeto criado, pulado com motivo, avisos/erros, início/fim de estágio e resumos), `warn`, `error`. |
| `PG_CONNECT_TIMEOUT_MS` / `PG_STATEMENT_TIMEOUT_MS` | Timeouts de conexão e de statement (padrão 20000 / 180000 ms). |

## Comandos

```powershell
npm run check                 # conectividade, contagens do dicionário, escopo alvo e inventário do destino
npm run dictionary:export     # exporta o dicionário (upsert por PK)
npm run objects:apply         # cria os objetos físicos a partir do dicionário já exportado
npm run run                   # dictionary:export + objects:apply em uma única execução registrada
npm run status                # lista as execuções registradas
```

Opções relevantes (também disponíveis via `npx tsx src/index.ts <comando> --help`):

- `dictionary:export [--tables ss009,ss012] [--replace] [--dry-run]`
  - `--replace` faz `DELETE` + `INSERT` em vez de upsert por PK.
- `objects:apply [--dry-run] [--stages prereqs,types,...] [--with-routines] [--fail-fast]`
  - `--dry-run` não executa DDL; persiste o SQL planejado nos eventos.
  - `--stages` filtra/ordena a execução na ordem do motor (as dependências são sempre respeitadas).
  - `--with-routines` executa o estágio opcional `routines` (Delphi `LoadProcedures`).
  - `--fail-fast` interrompe no primeiro objeto com erro (faz rollback da transação do estágio).
- `run [--dry-run] [--replace] [--tables ...] [--stages ...] [--with-routines] [--fail-fast]`
  - Em `--dry-run` com destino vazio, a leitura do dicionário para o plano é feita na origem.
- `status [--run <id>] [--limit <n>] [--errors] [--level <nivel>] [--sql] [--json]`
  - `status` lista as últimas execuções; `status --run 12 --errors --sql` mostra os erros/avisos da execução 12 com o SQL.

Exemplos:

```powershell
# Diagnóstico inicial
npm run check

# Exporta o dicionário e depois cria os objetos
npx tsx src/index.ts run

# Simula tudo sem escrever no destino
npx tsx src/index.ts run --dry-run

# Reaplica apenas índices e constraints
npx tsx src/index.ts objects:apply --stages indexes,constraints

# Detalhes de uma execução
npx tsx src/index.ts status --run 3 --errors --sql
```

## Como funciona

### 1. `dictionary:export`

Para cada tabela do dicionário:

1. Introspecciona a origem (`pg_attribute`, `pg_constraint`): colunas, tipos, defaults, sequências referenciadas em `nextval(...)`, PK e UNIQUE. Triggers, FKs, checks e índices não-PK/UNIQUE da origem **não** são copiados.
2. Cria a tabela no destino se não existir (`CREATE TABLE public.<tabela>`) e as sequências necessárias (`CREATE SEQUENCE IF NOT EXISTS`).
3. Copia os dados via `COPY (SELECT ...) TO STDOUT (FORMAT csv)` → `COPY <staging> FROM STDIN (FORMAT csv)` com `pg-copy-streams`, usando uma tabela temporária `ON COMMIT DROP`.
4. Confere a contagem origem × staging × destino; faz upsert por PK (`ON CONFLICT (...) DO UPDATE`) ou `DELETE` + `INSERT` (`--replace` ou tabela sem PK).
5. Ajusta as sequências com `setval(max(coluna))` e registra o resultado.

Cada tabela roda em sua própria transação no destino; a origem é lida em transação `REPEATABLE READ READ ONLY`. Se a tabela já existir no destino, os dados são atualizados (triggers existentes no destino podem disparar durante o upsert).

### 2. `objects:apply`

Lê o dicionário do **destino** (após a exportação) e executa os estágios na ordem do motor Delphi. Cada estágio roda em uma transação; cada objeto roda em um `SAVEPOINT`, de modo que uma falha é registrada (com SQL e mensagem) e os demais objetos continuam. Objetos já existentes são pulados (idempotência).

No console, com `LOG_LEVEL=info` (padrão), todas as operações são detalhadas: início de cada estágio (`[3/11] stage started`), cada objeto criado (`OK ... created ...`), cada objeto pulado com o motivo (`INFO ... skipped ...: already exists` / avisos de FK fora do escopo), falhas (`ERROR ... failed ... :: mensagem`) e o resumo por estágio e geral (`apply finished: created=... skipped=... failed=...`). Com `LOG_LEVEL=debug` o SQL de cada operação também é exibido e persistido; em `--dry-run` cada operação planejada aparece como `[dry-run] ...`. O histórico completo (com SQL) fica no SQLite local e pode ser consultado com `status --run <id> --sql`.

| Ordem | Estágio | O que cria | Fonte no dicionário |
|---:|---|---|---|
| 1 | `prereqs` | Extensões `plpgsql`, `uuid-ossp`, `pgcrypto`; extensão `lo` (fornece domínio `lo`, `lo_oid` e `lo_manage`; fallback manual se a extensão não estiver disponível); funções `sys_default`, `sys_nextval`, `sys_paramfunction` (arquivos em `sql/imports/funcs`); 10 views `mcsys*` (`sql/imports/views`); tabelas `mc_version` e `mc_scripts` (sem `INSERT`, como no Delphi). | — |
| 2 | `types` | Tipos compostos (`CREATE TYPE`). | `ss119` + `ss120` + `ss086` |
| 3 | `domains` | Domínios não virtuais (`virtual = 0`). | `ss023` + `ss085` + `ss086` |
| 4 | `tables` | Tabelas do escopo alvo (`table_sys=1, status=0, view=0`, modos 0/1/2), com colunas ativas de `ss012` (`status=0`, `expression` vazia), tipos/defaults/NOT NULL/arrays e `GRANT` opcional. Tabelas já existentes no destino não são recriadas: colunas de `ss012` ainda ausentes no destino são adicionadas com `ALTER TABLE ... ADD COLUMN` (subconjunto do `UpdateTables` do Delphi — nada é descartado ou re-tipado). | `ss009` + `ss012` + `ss085` + `ss086` |
| 5 | `sequences` | Sequências de `ss006` (`lower(seqname)<sufixo>_seq`); se `rotina` estiver preenchida, o valor inicial vem da execução da rotina. | `ss006` |
| 6 | `operators` | Operadores de `ss128` (ex.: `+` para `(varchar, varchar)` → `sys_00029`). Se a função de implementação ainda não existir, ela é criada a partir de `ss036` como dependência. | `ss128` + `ss036` |
| 7 | `routines` | **Opcional** (`--with-routines` / `APPLY_ROUTINES=true`): rotinas globais do Delphi `LoadProcedures` (`ss036` tipo 1, 3, 6 e tipo 2 via `ss009`). | `ss036` |
| 8 | `indexes` | Índices `nivel = 2` (`idx_<tabela>_<index_>`), colunas ordenadas por `recno` (`tipo=1` ASC, senão DESC), `WHERE` opcional (a cláusula `WHERE` é transpilada, então marcadores como `####`/`[(alias)]`/`???` são resolvidos, como no Delphi). | `ss013` + `ss121` |
| 9 | `constraints` | PK, UNIQUE, CHECK e FK (ordem PK → UNIQUE → CHECK → FK), nomes `mcerr_<constname>[_<sufixo>]`. FKs cujo destino está fora do escopo aplicado são **puladas com aviso**. | `ss032` |
| 10 | `rules` | Regras `CREATE RULE` (nenhuma se aplica ao escopo alvo neste dicionário; o estágio é genérico). | `ss062` |
| 11 | `triggers` | Funções de trigger (`ss036` tipo 2 das tabelas alvo, `CREATE [OR REPLACE] FUNCTION ...`) e os `CREATE TRIGGER` correspondentes (nome do trigger = nome físico da função; `action=1` → `BEFORE`, senão `AFTER`; eventos conforme `insere`/`altera`/`deleta`). | `ss036` + `ss009` |

Nomes físicos seguem o transpiler Fluent (`CFCoreLexer`/`CFCoreDictionary`):

- modo `0`: sem sufixo;
- modo `1`: `<APP_COMPANY>000` (ex.: `0000000`);
- modo `2`: `<APP_COMPANY><APP_BRANCH>` (ex.: `0000001`).

No SQL do dicionário (`ss036`, `ss032.check_stmt`, `ss062.stmt`) o transpilador replica as marcações do Delphi: `[(alias)]` (resolve tabela em `ss009`), `<rotina>####???` / `<rotina>####000` (resolve rotina em `ss036` e aplica o sufixo do modo), e `####`/`???` isolados (empresa/filial corretos, inclusive dentro de literais).

### Escopo atual (empresa `0000`, filial `001`)

- 173 tabelas alvo: 122 modo 0, 31 modo 1, 20 modo 2.
- 2.840 colunas ativas, 7 tipos compostos, 5 domínios não virtuais, 2 sequências, 1 operador, 2.223 rotinas no estágio opcional (`LoadProcedures`), 340 índices (`nivel=2`) e 918 constraints (171 PK, 368 UNIQUE, 28 CHECK, 351 FK — 16 FKs referenciam tabelas fora do escopo e são puladas com aviso).
- 51 definições de trigger (tipo 2) para tabelas alvo. Funções auxiliares chamadas pelos corpos dos triggers (ex.: `sys_email`, `sys_msg0000000`, `mc_getflag0000001`, `sys_tglocked0000000`) só existem se o estágio `routines` for aplicado ou se já estiverem no destino; a criação do trigger não valida o corpo, mas a execução em runtime falhará sem elas.

## Decisões e diferenças em relação ao Delphi

- **FK `ON DELETE`**: o Delphi usa por engano `onupdate` nos dois lados; aqui `ON UPDATE` e `ON DELETE` usam as colunas corretas (`onupdate`/`ondelete`: 1 restrict, 2 cascade, 3 set null, 4 set default).
- **`GRANT`**: sintaxe válida `GRANT ALL ON TABLE public.<x> TO GROUP <role>`, apenas quando `APP_ROLE` está definido (o Delphi gerava `GRANT ALL ON <x> TO <role>` em views).
- **Sequências**: `CREATE SEQUENCE ... INCREMENT BY n START WITH n;` com ponto e vírgula e nomes schema-qualified.
- **Sem vazamento de temporárias**: staging do `COPY` é `TEMP ... ON COMMIT DROP`; não há tabelas `temp<hash>` persistentes.
- **Sem erros silenciosos**: toda falha por objeto é registrada em `Event` (com SQL, mensagem, código e detalhe do PostgreSQL) e contabilizada no resumo; o comando termina com código 1 se houver falhas.
- **Operadores**: o Delphi executa `CheckOperators` antes de `LoadProcedures` e falha em banco novo sem `sys_00029`; aqui a função de implementação é criada como dependência do operador quando ausente.
- **Falhas de FK fora do escopo**: em vez de erro, a constraint é pulada com `WARN` e listada no resumo (`warningsList`), pois tabelas como `SF1`, `SB4`, `SS096` etc. não fazem parte de `table_sys=1`.
- **`lo_manage` em banco gerenciado**: `lo_manage` é uma função `LANGUAGE c`; em vez de `CREATE FUNCTION ... LANGUAGE c` (que falha com `permission denied for language c` em papéis não-superuser, como o `postgres` do Supabase), o estágio `prereqs` instala a extensão confiável `lo` (`CREATE EXTENSION lo`), que cria o domínio `lo`, `lo_oid` e `lo_manage`. Se a extensão não estiver disponível, mantém o fallback manual (compatível com superuser). Domínio/funções avulsos de execuções antigas, sem dependências, são substituídos pela extensão.
- **`mc_version`/`mc_scripts`**: criadas (como no bootstrap do Delphi), mas não há `INSERT` de versão/script.
- **Fechamento de FKs do dicionário**: o padrão exporta também `ss018, ss034, ss035, ss056, ss057` (tabelas de sistema referenciadas por FKs das tabelas do dicionário, ex.: `ss009.obj_id → ss018`, `ss012.er_codigo → ss056`). Sem elas, essas FKs falhariam em um banco onde as tabelas alvo estão vazias; `--tables`/`DICTIONARY_TABLES` permitem sobrescrever a lista.
- **Triggers que dependem de objetos fora do escopo**: `SS_00001` (tabela `ss0270000000`) usa `[(sfj)].sfj_pessoa%type` e outras âncoras `%TYPE` em tabelas `table_sys = 0` (`SFJ/SFH/SFI/SE2/SA1`), que não são criadas pelo escopo `table_sys = 1`; o PostgreSQL valida `%TYPE` na criação da função, então `ss_000010000000` falha com erro de sintaxe/tipo e o trigger correspondente também é registrado como falha. Em um banco completo (fluxo Delphi com todas as tabelas) essas tabelas existem. Os outros 50 pares função+trigger do escopo são criados normalmente.
- **`CreateLicensedBranches`, `SecurityUpdate`, `CreateView`, `LoadInternalProcedures` (`_sys_a`/`_sys_b`) e scripts `.spt.bin`/`.bin` continuam sem implementação**: o escopo é criação de objetos para `table_sys=1, status=0, view=0`. Tabelas/views fora do escopo e triggers internos de auditoria não são criados. Um subconjunto seguro de `UpdateTables` foi adicionado (veja acima): colunas ausentes em tabelas existentes são incluídas com `ALTER TABLE ... ADD COLUMN`, sem descartar, renomear ou re-tipar colunas existentes.
- **`UpdateTables` (subconjunto seguro)**: tabelas alvo já existentes no destino não são recriadas; colunas declaradas em `ss012` e ainda ausentes no destino são adicionadas com `ALTER TABLE ... ADD COLUMN` dentro de savepoint, com falha registrada por tabela e continuação dos demais objetos.
- **`WHERE` de índices transpilada**: as cláusulas `WHERE` dos índices (`ss013`) passam pelo transpilador Fluent antes de serem aplicadas, resolvendo `####`, `???` e `[(alias)]` com os mesmos modos de tenant do restante do dicionário.
- **`DICTIONARY_TABLES` duplicada**: entradas repetidas na variável (ou `--tables`) são ignoradas (deduplicadas).
- **`objects:apply --dry-run` em destino vazio**: quando o destino ainda não tem as tabelas `ss*`, a leitura de metadados do dicionário para o plano de aplicação cai de volta para o banco de origem.

## Histórico e diagnóstico

Toda execução cria um `Run` e eventos `Event` no SQLite local:

```powershell
npm run status
npx tsx src/index.ts status --run 4 --errors --sql
npx tsx src/index.ts status --run 4 --level debug --limit 0
```

O resumo de cada estágio (`created`, `planned`, `skipped`, `failed`, `warnings`, `errors[]`, `warningsList[]`, duração) fica em `Run.summaryJson`; o SQL completo de cada objeto fica em `Event.sql` (truncado em 20.000 caracteres).

## Desenvolvimento

```powershell
npm run typecheck
npm run build
node dist/index.js --help
```

Estrutura principal:

```
src/config.ts              configuração e validação (.env / zod)
src/identifier.ts          sufixos de tenant, quoting e tipos ss086
src/db/connections.ts      pools pg e checagens de catálogo (pg_class/pg_proc/...)
src/logger.ts              RunLogger (console + Prisma) e startRun/finishRun
src/prisma.ts              PrismaClient (SQLite local)
src/engine/dictionary.ts   dictionary:export (introspecção + COPY + upsert + verificação)
src/engine/metadata.ts     consultas ao dicionário (ss009/ss012/ss036/ss032/...)
src/engine/ddl.ts          geração pura de DDL de cada estágio
src/engine/transpiler.ts   transpilador Fluent (sufixos, [(alias)], ####???)
src/engine/apply.ts        orquestração dos estágios, transações e savepoints
src/commands/check.ts      comando check
src/commands/status.ts     comando status
src/index.ts               CLI (commander)
sql/imports/funcs|views    SQLs de pré-requisitos copiados de fluent/System/Imports
prisma/schema.prisma       modelos Run e Event (SQLite)
```
