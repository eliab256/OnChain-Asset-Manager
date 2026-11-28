# CLAUDE.md

Guida per Claude Code su questo repository. Progetto didattico, non auditato, non destinato a mainnet.

## Progetto

Index fund on-chain a due asset, denominato in USDC. Foundry, solc 0.8.26, `evm_version = cancun`, **optimizer acceso (100 runs), `via_ir` disattivato** (attenzione allo stack-too-deep: usare scoping a blocchi). OpenZeppelin `contracts` e `contracts-upgradeable` v5.5.0.

Cartelle:
- `src/`: contratti. `script/`: deploy (`DeployPeriphery.s.sol`, `DeployAndInitNewIndex.s.sol`, `FundAccounts.s.sol`, `RefreshMockFeeds.s.sol`, `HelperConfig.s.sol`, `HelperConfigFromDeployment.s.sol`, `DeploymentFile.sol`, `CodeConstants.sol`). `deployments/<chainId>.json`: indirizzi scritti dagli script (solo sotto `--broadcast`), si committano. `test/`: unit (`test/unit/`) e fork su mainnet (`test/integration/`).
- `bin/`: script shell di sviluppo (`dev.sh`, `snapshot.sh`, `anvil-common.sh`). `docker-compose.yml`: Postgres locale (porta host 5434). `.anvil/`: snapshot e log di anvil, non si committa. TypeScript 7 (compilatore nativo, `tsc` di `typescript@7`): `tsconfig.base.json` nella root (i pacchetti lo estendono). Lint con oxlint in `.oxlintrc.json` (type-aware tramite `oxlint-tsgolint`, regole riprese da ESLint `recommended` + `typescript-eslint` `recommendedTypeChecked` + `react-hooks`/`react-refresh` per `apps/web/**`); ESLint è stato tolto il 2026-11-04.
- `apps/indexer/` (`@oam/indexer`, Node, ESM): indexer off-chain in TypeScript con viem (Fase 4), eseguito con `tsx`: fatti configurazione, logger, layer `chain/`, repository di base, pipeline, backfill e scoperta degli Index, il live (passi 1-5 di `localHelpers/indexer-roadmap.md`: `npm start` indicizza dal checkpoint all'head, resta in ascolto via WebSocket e timer di guardia e si ferma pulito con Ctrl-C), il flusso di acquisto (passo 6: `IndexCreated`, `SharesMinted`, `Transfer`), il reorg (passo 7: risalita al blocco comune, rollback in una transazione, ricalcolo di `Index` e `Position`) e il replay come controllo generale (passo 8: `dumpChainState` di `test/helpers/dump.ts` legge da solo ogni tabella dello schema, `test/replay.anvil.integration.test.ts` è lo scenario che i passi successivi estendono) e seed, redeem e allowance (passo 9: `IndexInitialized`, `SharesBurned`, `Approval` e la rilettura delle allowance dopo un `Transfer`, anche nel rollback) e azioni e rebalance (passo 10: `IndexActionLog`, `Rebalance`, `caller` abbinato guardando avanti nei log della tx) e pesi e fee (passo 11: `WeightProposal` con scadenza a fine blocco e riapertura nel rollback, `FeeCollection`) e prezzi e NAV (passo 12: lettura dei feed a ogni blocco prima della transazione, `PricePoint`, `NavSnapshot` calcolato con l'SDK, `src/endOfBlock.ts`) e costo personale (passo 13: `PositionCost` e `TransferCost` ricalcolati da zero a fine blocco con `recomputeCostsOfUsers` di `@oam/db`, la funzione che userà anche l'API) e ruoli (passo 14: `RoleMember` da `RoleGranted` / `RoleRevoked` di IndexManager e Timelock); mancano gli altri handler, dal passo 15. Struttura e regole in `apps/indexer/indexer.md` (layer, elaborazione per blocco, come si scrive un handler): leggerlo prima di scrivere l'indexer e aggiornarlo nello stesso commit; cosa va in quale tabella resta in `packages/db/db.md`. `apps/web/` (`@oam/web`): front-end Vite 7 + React 19 + wagmi 2 + RainbowKit, oggi solo scheletro (Fase 6); `tsconfig.json` estende la base con DOM e `moduleResolution: bundler`, regole React nell'override `apps/web/**` di `.oxlintrc.json`. `packages/` e `apps/`: workspace npm, `abi` (`@oam/abi`, ABI generate e indirizzi dei deploy), `sdk` (`@oam/sdk`) e `db` (`@oam/db`).
- **DB**: `packages/db` (`@oam/db`, Prisma 7 + `@prisma/adapter-pg`): schema, migrazioni e `createPrismaClient`, condivisi da indexer, API e keeper. Convenzioni, mappa evento → tabella e regole di reorg in `packages/db/db.md`; il perché delle scelte in `localHelpers/prisma-explain.md`. Il client generato (`src/generated/`) non si committa.
- **SDK**: tutto ciò che riguarda `packages/sdk` (struttura, regole, errori, test, deviazioni dalla skill `web3-sdk-structure`) è in `packages/sdk/sdk.md`. Leggerlo prima di modificare l'SDK e aggiornarlo nello stesso commit. In breve: l'SDK non fa I/O, restituisce calldata, descrittori di lettura, typed data e parser; front-end e keeper eseguono. Dal 2026-10-28 copre anche il MultiSig (`MultiSigCalls`, conferme EIP-712 con `buildConfirmTypedData`, `decodeProposal`) e le azioni admin che passano da lì (`createIndex`, `initializeIndex`, ruoli, `PriceFeedManagerCalls`); restano fuori Timelock e upgrade.
- Documenti: `README.md` (architettura e uso), `invariant.md` (invarianti per contratto), `front-end-ideas.md` (idee e decisioni per la webapp, per ora il costo delle shares ricevute per trasferimento). In `localHelpers/`: `roadmap.md` (piano di lavoro off-chain: monorepo, SDK, indexer, API, keeper, notifiche, front-end, load balancer davanti all'API come Fase 10), `indexer-roadmap.md` (ordine dei lavori dell'indexer, passo per passo, con lo stato), `codeReview.md` (security review corrente), `eventCheck.md` (audit degli eventi per l'indexer), `apis.md` (elenco delle API del backend), `eventResume.md` (eventi per contratto e mappa API → eventi), `architettura-progetto-defi.md` (ruoli di indexer, SDK, API e backend, con esempi del progetto), `prisma-explain.md` (motivazioni dello schema del DB), `sdkModify.md` (analisi del vecchio SDK, superata dalla riorganizzazione del 2026-10-27), `TODO.md`.

## Architettura

- **IndexManager** (non aggiornabile): valida e registra gli Index (li crea tramite `IndexFactory`), orchestra init, rebalance, pesi e fee. Nel costruttore crea tre proxy ERC1967 e ne salva gli indirizzi come immutabili:
  - **SwapManager** (UUPS): costruisce i parametri di swap V3/V4 per il Universal Router. Owner = IndexManager.
  - **PriceFeedManager** (UUPS): un feed Chainlink per asset con `maxDelay`; sostituzione con timelock 2 giorni + 3 di finestra. Owner = IndexManager.
  - **Router** (UUPS): entry point degli utenti. Tutti gli Index salvano lo stesso proxy come immutabile `i_router`. Nessun owner.
- **IndexFactory** (non aggiornabile, nessun evento, senza permessi): split-code factory. Il costruttore riceve `type(Index).creationCode`, lo divide in due contratti dati (`src/libraries/SplitCode.sol`, runtime = `0x00` + metà) e `deployIndex` lo ricompone con `extcodecopy` e fa CREATE2 (salt `keccak256(asset0, asset1)`). Passa sempre `msg.sender` come `_indexManager` del nuovo Index: chi la chiama direttamente ottiene un Index gestito da sé e non registrato. Indirizzo immutabile nell'IndexManager (`getIndexFactory()`); deployata da `DeployPeriphery` prima dell'IndexManager.
- **Index**: vault ERC20 (shares + permit), senza `AccessControl` (modificatori `onlyIndexManager`/`onlyRouter` su immutabili), riserve interne `s_asset*Reserve` (non `balanceOf`), NAV da Chainlink, swap tramite il Universal Router di mainnet (immutabile).
- **Upgrade**: solo tramite il `TimelockController` di OpenZeppelin, unico `upgrader` dei tre proxy via `src/UpgraderAuth.sol` (slot ERC-7201, nessun setter). Delay minimo 2 giorni, MultiSig proposer/executor/canceller, admin = nessuno, nessuna finestra di scadenza. L'IndexManager **non** ha funzioni di upgrade.
- **MultiSigWallet** 2-di-3 con conferme EIP-712. Riceve `DEFAULT_ADMIN_ROLE` e `ASSET_MANAGER_ROLE` sull'IndexManager (creazione e init degli Index, proposta e cancellazione dei pesi, feed). Il keeper usa `REBALANCER_ROLE` per rebalance ed esecuzione dei pesi (dal 2026-11-14) e `FEE_COLLECTOR_ROLE` per le fee. Dopo il deploy i due ruoli li hanno `config.rebalancer` e `config.feeCollector` e anche il MultiSig, come riserva se il keeper è fermo o ha perso la chiave (le fee raccolte dal MultiSig vanno al MultiSig, `collectFees` paga `msg.sender`). Il deployer non tiene ruoli, tranne dove è lui stesso `config.rebalancer` o `config.feeCollector` (config di mainnet).
- Storage dei proxy: solo ERC-7201 (`onchainassetmanager.storage.<Contratto>`), niente variabili negli slot sequenziali.
- Eventi: l'Index è la fonte unica dei dati di stato; l'IndexManager emette solo `IndexCreated`, `IndexActionTriggered(index, caller, action)` e `IndexActionFailed(index, caller, action, reasonData)` con il revert data originale. Nelle azioni singole (rebalance, esecuzione dei pesi, raccolta fee) l'evento copre solo i custom error dell'Index: gli errori comuni (revert data sotto 4 byte come l'out-of-gas, `Error(string)`, `Panic`) fanno revert con lo stesso revert data, così `eth_estimateGas` non restituisce un gas limit con cui l'azione fallisce. Le varianti batch assorbono qualunque fallimento. Lo stesso vale dentro l'Index: in `executeWeightUpdate` un errore comune del rebalance interno fa revert dell'esecuzione invece di emettere `WeightsUpdateRebalanceFailed`.

## Comandi

```bash
forge build                # compila
forge build --sizes        # dimensioni: tutti i contratti di src/ sotto EIP-170
forge test                 # suite completa, fork inclusi (richiede MAINNET_RPC_URL in .env)
forge test --match-path "test/unit/**"   # solo unit test, senza RPC
make test / make unittest / make integrationtest / make coverage
forge install              # reinstalla le librerie ai commit di foundry.lock
npm install                # dipendenze Node di tutti i workspace (packages/*, apps/*), un solo lockfile
npm run abi / make abi     # forge build + rigenera packages/abi/src/generated.ts
npm run abi:watch          # rigenera a ogni modifica di src/
npm run check-abi / make check-abi   # fallisce se le ABI generate non sono in git
git config core.hooksPath .githooks  # una volta per clone: attiva il pre-commit
make anvil && make deploy-anvil      # in due terminali: anvil pulito con mock
make anvil-fork && make deploy-fork  # fork di mainnet al blocco 26.178.000, chain id 31338
make deploy-index INDEX_ASSET_A=LINK INDEX_ASSET_B=COMP   # un index in più (variabili INDEX_*)
make fund                  # WETH/WBTC/USDC agli account 0-9 di anvil e 10 ETH di gas a rebalancer e fee collector (anvil o fork), solo ricarica
make snapshot              # anvil pulito + deploy + fund, stato in .anvil/31337.json (con --preserve-historical-states: senza, dopo --load-state le letture ai blocchi passati falliscono)
make dev                   # Postgres + chain + contratti + account finanziati (DEV_PROFILE=fork per il fork)
make db / make db-down     # Postgres di docker-compose.yml
npm run migrate --workspace @oam/db    # applica/crea migrazioni (serve packages/db/.env)
npm run generate --workspace @oam/db   # rigenera il client Prisma (lo fa anche npm install)
npm run lint / npm run typecheck   # oxlint (type-aware) e tsc 7 su tutti i workspace
npm run dev --workspace @oam/indexer   # indexer (serve apps/indexer/.env, modello in .env.example); unit test: npm test --workspace @oam/indexer
npm run test:integration --workspace @oam/indexer   # test su Postgres (DB oam_test da TEST_DATABASE_URL, creato e migrato dal setup) e anvil (TEST_RPC_URL, snapshot caricato; senza, la suite anvil si salta): serve make db
npm run dev --workspace @oam/web   # front-end su http://localhost:5173 (build: npm run build --workspace @oam/web)
```

Deploy locale: account di default di anvil (0 = deployer e owner 1, 1 e 2 = owner). `deploy-anvil` finanzia gli account dopo il deploy (i mock esistono solo da lì), `deploy-fork` prima (il deployer serve gli asset per il deposito). Dopo `--load-state` il tempo di anvil salta all'ora attuale: `make refresh-feeds` rinfresca i feed mock (`make dev` lo fa da solo). Lo snapshot vale solo per anvil puro. Il fork usa chain id 31338 (`FORK_CHAIN_ID`), non 1. I broadcast usano `--legacy` (sul fork il RPC upstream risponde 503 a `eth_feeHistory` con percentili). `DeployAndInitNewIndex` da riga di comando richiede `--sig "run()"`.

ABI: `packages/abi` (`@oam/abi`, workspace npm) genera con `@wagmi/cli` le ABI tipizzate di Index, IndexManager, IndexFactory, Router, SwapManager, PriceFeedManager, MultiSigWallet e TimelockController. `generated.ts` si committa e non si modifica a mano. `addresses.ts` espone gli indirizzi dei proxy per chain letti da `deployments/<chainId>.json`. `@wagmi/cli` è una devDependency di `packages/abi`. Il pre-commit (`.githooks/pre-commit`) lancia `check-abi` quando sono in stage file di `src/`, `packages/abi/` o `foundry.toml`. Il plugin foundry di wagmi non lancia `forge` da solo (`build: false`): passa il percorso al comando senza virgolette e il percorso del repo contiene uno spazio; per questo `forge build` lo lanciano gli script npm.

Stato atteso: 1035 test passati su 51 suite.

Attenzione: `forge lint` può lasciare in `out/` artefatti senza bytecode. Il `forge test` successivo salta la compilazione e perde in silenzio alcune suite (fork comprese) senza segnalare errori. Dopo un `forge lint` lanciare `forge build --force` prima dei test, e controllare sempre il numero di suite.

## Regole di lavoro

- **Delega obbligatoria del codice**:
  - contratti e script (`src/`, `script/`) → subagent `solidity-developer`;
  - test e mock (`test/`) → subagent `foundry-test-writer`;
  - l'agente principale pianifica, legge il codice, esegue build e test, scrive la documentazione (`README.md`, `invariant.md`, i file in `localHelpers/`, questo file) e verifica i risultati.
- **Security review** → subagent `solidity-security-reviewer`, **solo** su richiesta esplicita dell'utente. Il reviewer è in sola lettura: build, test, `forge inspect` e `cast` li esegue poi l'agente principale.
- Dopo ogni modifica a `src/` o `test/`: `forge test` completo e aggiornamento dei documenti interessati (conteggio test incluso).
- Convenzioni Solidity: prefissi `i_` (immutabili) e `s_` (storage), errori `Contratto__Nome`, codice e commenti in inglese, NatSpec su funzioni ed eventi con le unità di misura. La documentazione del progetto è in italiano (tranne il README, in inglese).
- Non committare se non richiesto.

## Decisioni dell'utente da rispettare

- **ABI congelate dal 2026-10-24** (fine Fase 1): firme, eventi ed errori dei contratti in `packages/abi` non si cambiano senza una decisione esplicita dell'utente. Riferimento (sha256 di `generated.ts`) e procedura con l'elenco dei pacchetti da aggiornare: `localHelpers/roadmap.md`, Fase 1, voce "Congelamento". Una modifica che cambia l'ABI va segnalata all'utente prima di farla.
- **SwapManager non emette eventi.**
- **Schema Prisma** (`packages/db/prisma/schema.prisma`): ridisegnato il 2026-11-03 su richiesta dell'utente (registro `RawEvent` + tabelle di dominio, copertura delle Fasi 4-8). Dal 2026-11-11 le metriche personali (wallet collegati, prezzi dichiarati, costo medio e PnL) stanno in tabelle separate che le metriche dell'index non leggono mai. Dal 2026-11-12 i prezzi non arrivano da `AnswerUpdated`: l'indexer legge `latestRoundData()` sui proxy dei feed a ogni blocco, e `PricePoint` ha una riga per round. Il 2026-11-12, con il DB ancora senza dati, le migrazioni sono state compattate su richiesta dell'utente in una sola `20261112000000_init` (lo storico delle decisioni resta nei commit e in `localHelpers/prisma-explain.md`); il 2026-11-14, sempre su richiesta dell'utente, l'init è stato rigenerato per includere `UPGRADE_SCHEDULED` e `PRICE_FEED_PROPOSED` di `NotificationType` invece di tenerli in una seconda migrazione. Il 2026-11-15, ancora senza dati e su richiesta dell'utente, anche `20261114120000_index_name_proposal_expiry` (`Index.name`/`symbol`, `ProposalStatus.EXPIRED`, `overwritten` sulle due tabelle delle proposte, tolto `TimelockCall.executed`) è stata assorbita nell'init rigenerato: resta una sola migrazione, `20261112000000_init`. Da lì ogni modifica passa da una migrazione nuova (`npm run migrate`), mai da modifiche alle migrazioni esistenti, e va proposta all'utente prima di farla. Aggiornare `packages/db/db.md` nello stesso commit.
- **EIP-170 / EIP-3860**: risolto il 2026-10-14 con optimizer acceso (100 runs) e `IndexFactory` split-code. Runtime: `Index` 17.735 B (dal 2026-10-28), `SwapManager` 10.012, `IndexManager` 9.584 (dal 2026-10-27), `IndexFactory` 1.737 (limite 24.576). Non rimettere `type(Index).creationCode` nell'IndexManager.
- **Timelock degli upgrade senza finestra di esecuzione**: le operazioni superate si cancellano a mano.
- **Fork test fissati** al blocco `MAINNET_FORK_BLOCK` (`test/integration/ForkConstants.sol`, oggi 26.178.000). Serve un RPC archive. Se si cambia blocco, il pool WBTC/WETH deve restare entro l'1% dal prezzo Chainlink, altrimenti i test di rebalance falliscono con `V3TooLittleReceived`.
- **`lib/v4-periphery` fissata a `5da22e60`** (in `foundry.lock` e nel gitlink). Non aggiornarla alla punta di `main`: le versioni successive cambiano `IV4Router.ExactInputSingleParams` (campo `minHopPriceX36`) e diventano incompatibili con il Universal Router deployato su mainnet (`0x66a9893c…8Af`, che usa v4-periphery `3779387e`). Un aggiornamento va allineato alla versione del Universal Router usato.
- Ignorare i pacchetti Node.js (`node_modules`, `apps/`, `packages/`) quando si lavora sulle dipendenze Foundry.

## Stato della security review

Vedi `localHelpers/codeReview.md` (2026-10-12). Nessun Critical o High aperto. Aperti: M-02 (nessuna uscita senza swap né pausa, `updateRoute` irraggiungibile), M-04 (arbitraggio sul ritardo dell'oracolo), Low L-01…L-03, L-07…L-09 e L-11, vari Informational e Gas. L-10 (ruoli del keeper al deployer) è stato corretto il 2026-11-14 in `DeployPeriphery`; resta nella configurazione mainnet, dove keeper = deployer. La checklist pre-deploy è nella sezione 11. `IndexFactory` e `SplitCode` (2026-10-14) e la distinzione custom error / errore comune (`src/libraries/RevertData.sol`, usata da `_tryIndexAction` dal 2026-10-27 e da `Index.executeWeightUpdate` dal 2026-10-28) non sono ancora stati revisionati. Lo stesso vale per le modifiche del 2026-11-14: esecuzione dei pesi passata a `REBALANCER_ROLE` e nuovo layout dei ruoli in `DeployPeriphery` (keeper configurati e MultiSig come riserva).
