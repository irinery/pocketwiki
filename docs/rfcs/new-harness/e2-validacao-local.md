# Validação local do E2

A validação parte de três checkouts locais. Os SHAs abaixo identificam a tentativa de integração da PocketWiki #86 em 2026-12-01. São SHAs candidatos.

| Checkout | SHA testado |
| --- | --- |
| PocketWiki | `1f8fa862f49bf13fcf8374eba76c0340804a88c4` |
| PocketKernel | `c576984e1cfe76d99d56fb04ef204d95cb7602ff` |
| MiddlewareAuth | `6cce6d60f956e9a452c9c0a62356809a4927e314` |

## Pré-validação da integração

Em Darwin arm64 com Node v22.23.5, executei os comandos abaixo na raiz do checkout da PocketWiki. As variáveis apontavam para os outros dois checkouts existentes. O diretório de relatório era novo e vazio.

```sh
export POCKETKERNEL_NH00_ROOT MIDDLEWAREAUTH_NHTEST_ROOT
report_dir=$(mktemp -d "${TMPDIR:-/tmp}/pocketwiki-e2-preflight.XXXXXXXX")
./script/test_new_harness_e2e.sh --stage E2 --surface all --report-dir "$report_dir"
./script/verify_new_harness_gate.sh --stage E2 \
  --target-sha "$(git rev-parse HEAD)" --reports "$report_dir"
```

- Executor, saída 2. `NH-TEST configuration failure: missing fixture manifest stage: E2`
- Agregador, saída 1. `gate rejected: missing fixture manifest stage: E2`

A validação de identidade interrompeu a execução antes do primeiro par. O manifesto de hashes declara E0 e E1. O executor ainda despacha apenas os cenários herdados. A integração precisa incluir os fixtures dos seis serviços, seus entry points e verificadores antes de coletar os relatórios do E2.

## Dependências para retomada

| Frente | Dependências |
| --- | --- |
| CI do Kernel · #66 | Execução cross-UID no macOS com os dois UIDs previstos pelo rig |
| Autoridade e ledger · #67 e #68 | #67 libera #68 e o início de Providers, Permissões e Workspaces |
| Providers · #69 a #71 | #69 depende de #67. #70 e #71 dependem de #69 |
| Composer · #72 a #74 | #72 concluída. #73 depende da integração do seletor e da leitura pelo entry point. #74 depende de #73 |
| Permissões · #75 a #77 | #75 depende de #67. #76 e #77 dependem de #75 |
| Workspaces · #78 a #80 | #78 depende de #67. #79 depende de #78. #80 depende de #79 |
| Memória · #81 a #83 | #81 depende da PocketWiki #63. #82 e #83 dependem de #81 |
| Diagnósticos · #84 e #85 | #84 depende da PocketKernel #20. #85 depende de #84 |

Na integração da #86, validar os três SHAs finais e os hashes de schema, fixtures e matriz nos 12 pares cumulativos. Registrar os comandos, seed, modo de autenticação, evidências sanitizadas e relatório com `gate_passed=true` e zero skips para revisão na PocketWiki #40.

## Checkpoints das frentes locais

| Issue | Evidência local | O que falta |
| --- | --- | --- |
| #66 | PocketKernel `dbe40d2325438b3fa449cdd15adee52896a35304` registra a inspeção do Mac disponível | Validar o binário cross-UID em macOS descartável com dois UIDs dedicados |
| #67 | Candidato Kernel `25370003e485becc4b84138b8c917e816c809973` compilado para Linux arm64 com Go 1.26.0. Comando, hash do binário e política do container no checkpoint `94eaffe199da3daad3ee018ca0b97aee1c2cdcc8` | Autorizar as operações do teste sobre seu próprio estado sintético e executar o fixture |
| #73 | Wiki `cf8476590c50abfd83593f5945c60eb312f0dc1d`. Gateway autenticado preservou o draft quando a leitura live foi recusada. A captura Swift por descritor passou com anexo sintético | Integrar seletor e transporte ao host autenticado e demonstrar a leitura live pelo entry point |
| #63 e #81 | Wiki `01b25ad2e31feacd258011508b1af965256e1376` registra a falta de autoridade por descritor e a verificação da validação de eventos e caminhos distintos por projeto | Implementar a concessão de raiz e provar captura, isolamento e proveniência no serviço |
| PocketKernel #20 e Wiki #84 | Wiki `1f8fa862f49bf13fcf8374eba76c0340804a88c4` passou os seis testes da fachada com portas injetadas. O candidato Kernel `090130492c06f7b78a1654a9022cfefb510e9ad8` passou o teste de mapeamento de estados independentes | Integrar os adapters, o transporte autenticado antes de usar credenciais e a rota pública |

Os comandos abaixo passaram localmente sem skips nas linhas executadas. A captura Swift produziu `native object capture: ok`. A suíte JavaScript de diagnóstico usou portas injetadas. A validação de estados no Kernel rodou com Go 1.26.0 e acesso ao proxy de módulos desativado.

```sh
# PocketWiki no SHA do Composer acima
node --test Tests/Harness/composer/live-root-gateway-disabled.test.mjs
task_tmp=$(mktemp -d "${TMPDIR:-/tmp}/e2-73-verified.XXXXXXXX")
swiftc -module-cache-path "$task_tmp/swift-cache" \
  Sources/PocketWikiMac/Services/Harness/Composer/ComposerObjectCapture.swift \
  Tests/Harness/composer/swift-object-capture-test.swift \
  -o "$task_tmp/object-capture-test"
"$task_tmp/object-capture-test"

# PocketWiki no SHA da fachada acima
node --test Tests/Harness/diagnostics/service.test.mjs

# PocketKernel no SHA de diagnóstico acima
GOTOOLCHAIN=go1.26.0 GOPROXY=off go test -work ./harness/diagnostics \
  -run '^TestHealthComponents$' -count=1 -v
```

## Continuação local em 2026-12-02

- PocketWiki `6fcf3a0d80b497334f0e5728488264213b63edd4` adiciona `--retain-workdir` ao executor. `node --test Tests/NewHarnessE2E/retained-workdir.test.mjs` confirmou a preservação de relatório/log existentes e a reserva de uma saída nova. No mesmo SHA, o comando real abaixo saiu com código 2 por falta do manifesto E2, com diretório de saída vazio. Os SHAs de Kernel e MiddlewareAuth foram os da pré-validação acima. A opção preserva o workspace do executor principal. As rotinas chamadas pelas suítes gerenciam seus próprios arquivos e recursos.
- PocketWiki `e95324f64f94cea9b1cb5136b6cc989a1ef8f943` adiciona uma prova experimental de upload com prévia autenticada no Composer. `node --test Tests/Harness/composer/upload-http.test.mjs` passou com a rota desligada por padrão, staging só após confirmação do hash, expiração, replay recusado e revogação. Faltam host de produção, UI, revisão dos endpoints e a prova do recorte live.
- PocketWiki `6d493ecb6e17b4c8f00d6d320015f45afd543eb8` adiciona um leitor experimental de sessão com descritor herdado. `node --test Tests/Harness/memory/trusted-session-reader.test.mjs` passou com sessão legítima, dados inválidos e tamanho acima do limite existente. O host ainda precisa provisionar a raiz com autoridade e isolamento comprovados antes de ligar o leitor ao serviço.

```sh
# Na raiz do checkout com --retain-workdir, usando os dois checkouts locais.
export POCKETKERNEL_NH00_ROOT MIDDLEWAREAUTH_NHTEST_ROOT
report_parent=$(mktemp -d "${TMPDIR:-/tmp}/pocketwiki-e2-local.XXXXXXXX")
./script/test_new_harness_e2e.sh --stage E2 --surface all \
  --report-dir "$report_parent/report" --retain-workdir
```

### Transporte privado para o probe da #84

Reexecutei a prova integrada com PocketKernel `23fff6141f3a72cc0b05680132701d33270e4439` e MiddlewareAuth `acbb4425802801dedbcf2d728b5b28d93696b02f`. O Kernel iniciou o comando real com um socket Unix conectado herdado. A prova passou nos cenários `health` e `authorized`, com detector de corrida, zero skips e sem proxy ou listener TCP. A credencial do cenário autorizado é sintética. Faltam ligar o transporte à rota pública de diagnóstico e provar os estados, versões e capabilities exigidos pela #84. A primeira execução ampla do subagente usou testes com limpeza automática de diretórios sintéticos. A reexecução abaixo usou a versão focada que preserva os diretórios da fixture e o workspace do Go.

```sh
proof_root=$(mktemp -d "${TMPDIR:-/tmp}/e2-bridge-verified.XXXXXXXX")
# No checkout do MiddlewareAuth
GOPROXY=off go build -work -o "$proof_root/middleware" ./cmd/middleware-codex-oauth
# No checkout do PocketKernel, com o mesmo proof_root
GOPROXY=off MIDDLEWARE_PRIVATE_BINARY="$proof_root/middleware" \
  go test -work -race -tags nhmiddlewareprivate ./harness/diagnostics \
  -run '^TestMiddlewarePrivateIntegration$' -count=1 -v
```

### Pins cumulativos e validações de serviço

- PocketWiki `be5e7f21b249cd90cee1f48b92c712910c70749a`. `node --test Tests/NewHarnessE2E/dependency-pins.test.mjs Tests/NewHarnessE2E/retained-workdir.test.mjs` passou 2/2. Executor, agregador, hosts legados e host de UI do runtime leem os pins da etapa. O registro de E2 fica em `e2-dependency-pins.json` e será preenchido com as dependências finais depois da integração. Nova execução pelo CLI com os checkouts candidatos saiu 2 no executor e 1 no agregador, ambos por falta do manifesto de fixtures E2. Nenhum par rodou.
- PocketWiki `0fc14295842fb6a2343bdff05bb9c4b41d90ca7f`. `node --test Tests/Harness/composer/native-preview-store.test.mjs Tests/Harness/composer/object-broker.test.mjs Tests/Harness/composer/upload-http.test.mjs` passou 5/5. A porta privada de seleção mostrou os bytes e só os persistiu após confirmação do hash. O host autenticado de produção e o seletor da interface seguem pendentes.
- PocketKernel `b185e2b4eaa1a43b96613369076edf0aaf45d14d` e MiddlewareAuth `acbb4425802801dedbcf2d728b5b28d93696b02f`. Reexecutado o comando de integração acima no novo SHA do Kernel, com 3/3 cenários. O comando real recusou a credencial sintética inválida com 401 e o candidato mapeou o resultado para `AUTH_INVALID`. Ainda faltam rota pública, autorização, versões e capabilities de diagnóstico.

## Consolidação de 12/12/2026 · #87

Branch de trabalho `codex/e2-consolidacao` nos três projetos. A revisão de código testada nesta rodada foi a seguinte.

| Projeto | SHA |
| --- | --- |
| PocketWiki | `57ae34fe633dae46a05edb4f6b06f9a1f7e0be35` |
| PocketKernel | `bbe8b5543c640927b97cd8a7d025e1505bd17890` |
| MiddlewareAuth | `6cdd7a0d4196200e5f9b4f96c8c75f0212ceaab3` |

Em Darwin arm64, Node 26.13.1 e Go 1.26.0, a pré-validação conferiu os três checkouts e os pins de E2. O executor saiu com código 2 antes do primeiro par por falta dos handlers SERVICE-0003, 0006, 0007, 0013 e 0016. O agregador saiu com código 1 pela ausência de relatório. **Nenhum dos 12 pares recebeu aceite nesta rodada**. A aprovação anterior do E1 vale para os SHAs anteriores. O schema e a matriz permanecem congelados.

| Entrada ou binário | SHA-256 |
| --- | --- |
| Fixtures E2 | `8f175564f5784ba15f17e1642e7268489f953ff8fe8144b364576f7f136f2bef` |
| Schema | `5e281498327b182844a79391f36ef9bb2fdf6b463755d6a1a7182fe2fb149cbc` |
| Matriz | `d0a1404c0dfae0bd330a21a0e95941dc76614aa6837dda01713a9635c368c95f` |
| Worker de receipts | `d49d60130278b37cf39648f62df5360c571754954c861eaee7be00802ae07427` |
| MiddlewareAuth | `8946776e8408784ca8cdee43d7c66bf3020674cfe53307d70f408b779fc3bb15` |
| Rig Darwin cross-UID, apenas compilado | `b6a2f2b9ef354ebe983fbd3166fdea3c11c297bbbf5a64e0c4104f761b2bbc39` |

### Verificações focadas

Na Wiki passaram 46 testes e mais seis do agregador, zero skips no conjunto selecionado. O teste do verificador do Composer usa observações sintéticas fixas e altera cada campo para exigir recusa. A prova de memória passa um descritor herdado para outro processo e usa credenciais locais de dois projetos com os mesmos IDs de sessão. O teste de fonte viva usa receipt sintético. O teste de diagnóstico em JavaScript usa dependências injetadas.

```sh
node --test \
  Tests/Harness/memory/recall-projects.test.mjs Tests/Harness/memory/recall-grant.test.mjs \
  Tests/Harness/memory/trusted-session-reader.test.mjs Tests/Harness/composer/live-object.test.mjs \
  Tests/Harness/composer/authorization-window.test.mjs Tests/Harness/composer/object-grant-policy.test.mjs \
  Tests/Harness/composer/object-broker.test.mjs Tests/Harness/composer/read-disabled.test.mjs \
  Tests/Harness/composer/expiry.test.mjs Tests/Harness/composer/commit-window.test.mjs \
  Tests/Harness/composer/private-state.test.mjs Tests/NewHarnessE2E/dependency-pins.test.mjs \
  Tests/NewHarnessE2E/retained-workdir.test.mjs Tests/NewHarnessE2E/composer-proof.test.mjs \
  Tests/HarnessUI/composer/macos/private-upload-adversarial.test.mjs Tests/Harness/diagnostics/service.test.mjs
node --test --test-name-pattern='^(E0 aggregator|aggregator rejects|active dependency pins)' Tests/NewHarnessE2E/gate-aggregator.test.mjs
```

Em checkouts limpos, os comandos Go focados passaram com detector de corridas. O MiddlewareAuth real confirmou o catálogo autenticado, a ausência de perfil e a revogação. O sucesso da inferência foi exercitado com processo de teste. A prova privada de diagnóstico cobriu health, credencial válida e credencial inválida. O teste de workspace usa SQLite em memória. Em permissões foi executada só a recusa a host ou handle inválido.

```sh
export GOTOOLCHAIN=go1.26.0 GOPROXY=off
# No MiddlewareAuth, com MIDDLEWARE_PRIVATE_BINARY em caminho absoluto novo fora do checkout.
go test -work -race ./cmd/middleware-codex-oauth -run '^TestPrivateClientToken' -count=1
go build -work -buildvcs=true -o "$MIDDLEWARE_PRIVATE_BINARY" ./cmd/middleware-codex-oauth
# No Kernel, com MIDDLEWARE_PRIVATE_BINARY exportado.
go test -work -race -tags nhmanagedmiddleware ./harness/providers -run '^TestManagedMiddleware' -count=1 -timeout=90s
go test -work -race -tags nhmiddlewareprivate ./harness/diagnostics -run '^TestMiddlewarePrivateIntegration$' -count=1
go test -work -race ./internal/harnessdiagnostics -run '^TestExperimentalDiagnostics(RejectsMissingReadScopeBeforeProjection|KeepsUnsupportedIncrementalReadsClosed)$' -count=1
go test -work -race ./harness/datastore -run '^Test(StagedOwner(AuthorityRejectsInvalidProvisioning|EntryPointFailsClosedBeforeIO)|InstallerSpec.*|StagedIPC.*|GrantRejectsUnimplementedOperations|IPC(RequiresPeerCredentialGrantAndRevocation|RejectsClientPath|RejectsReplayAndEnforcesReadDeadline|ConnectionRateAndWriteLimits)|DecodeRequestRejectsDuplicateAndInvalidFields|GrantConcurrentRevocation)$' -count=1
go test -work -race ./harness/workspaces ./internal/harnesspermissions -run '^Test(RootRegistryCommandBindingChecksOwnedProjectAndGrant|DenyCandidateRejectsInvalidHostAndHandle)$' -count=1
```

### Executor e próximos passos

Configure `POCKETKERNEL_NH00_ROOT` e `MIDDLEWAREAUTH_NHTEST_ROOT` com os checkouts limpos dos pins. Use um diretório de relatório novo a cada execução. O agregador recebe o arquivo JSON. O modo de retenção preserva o workspace externo. As suítes ainda podem remover locks e outros auxiliares internos das fixtures.

```sh
report_dir="$PWD/relatorio-e2-$(git rev-parse --short HEAD)"
./script/test_new_harness_e2e.sh --stage E2 --surface all --report-dir "$report_dir" --retain-workdir
./script/verify_new_harness_gate.sh --stage E2 --target-sha "$(git rev-parse HEAD)" --reports "$report_dir/e2-all.json"
```

A primeira execução focada com limpeza restrita às fixtures próprias está registrada ao final deste documento. O modo `host_local` e a seed `20261102` pertencem ao executor. Os IDs dos objetos e os tokens efêmeros continuam locais. O build offline do worker foi verificado separadamente com caches locais e produziu o mesmo hash. O worker usa o ledger SQLite do Kernel sob escopo fixado pelo pai. Ainda falta provar a entrada integrada de produção.

```sh
export GOTOOLCHAIN=go1.26.0 GOPROXY=off
GOMODCACHE=$(go env GOMODCACHE)
GOCACHE=$(go env GOCACHE)
export GOMODCACHE GOCACHE
./script/test_new_harness_e2e.sh --stage E2 --surface service --only-service SERVICE-0005 \
  --report-dir "$PWD/relatorio-composer-$(git rev-parse --short HEAD)" --retain-workdir
```

1. #66–68 dependem do macOS descartável com UIDs distintos, do rig Linux staged e da validação de autoridade, revogação e recuperação do ledger. Preservar as cotas e a execução interna.
2. #69–80 exigem o host integrado, receipt auditável de decisão, concorrência entre aprovação e negação, identidade física da raiz e política de bindings. A divergência de `base_branch` segue aberta. O Kernel aplica 120 bytes e o schema admite 4096.
3. #63 e #81–85 exigem concessão de memória pelo host, recuperação, CAS, paginação, eventos ambientais e exportação com aprovação e redação.
4. #86 precisa dos seis serviços com verificação independente e dos seis pares herdados no mesmo trio de SHAs. A prova focada de 0005 não libera o gate. A fila de #41 a #44 continua condicionada às aprovações cumulativas.

## Prova privada de diagnóstico e permissões em memória

A base de Kernel passa a `780f5c01364aef9f23d1006d5557a4dfa2da963f` e o MiddlewareAuth permanece em `6cdd7a0d4196200e5f9b4f96c8c75f0212ceaab3`. As tabelas acima registram rodadas anteriores. Use as três árvores limpas, as variáveis de caminho absoluto `POCKETKERNEL_NH00_ROOT` e `MIDDLEWAREAUTH_NHTEST_ROOT` e caches Go previamente provisionados. O diretório de saída precisa ser novo, de preferência fora da árvore Git.

```sh
export GOTOOLCHAIN=go1.26.0 GOPROXY=off
GOMODCACHE=$(go env GOMODCACHE)
GOCACHE=$(go env GOCACHE)
export GOMODCACHE GOCACHE
node Tests/NewHarnessE2E/diagnostics-probe.mjs \
  --report-dir "$(dirname "$PWD")/diagnostico-$(git rev-parse --short HEAD)"
```

O probe confere pins e metadados VCS do MiddlewareAuth, executa o host Go com detector de corridas e testa o cliente ES contra as observações reais. A prévia de saúde inclui uma thread legível e um bridge com 401. A versão incompatível precisa ser rejeitada, o legado e capabilities devem responder 200. A prova compara os bytes do arquivo aprovado, exige um único arquivo no replay e recebe o evento de degradação do runtime entre páginas. O relatório local `diagnostics-probe.json` é parcial. Preserve o subdiretório privado localmente, sem publicá-lo. Ele contém os builds e as observações brutas.

Os testes usam SQLite e grants sintéticos em memória, uma rota privada por descritores herdados e o modelo de teste do legado. Ainda faltam autoridade persistente, reconciliação supervisionada, contrato de logs, filtro por run e ativação pelo host. A fixture interna limita a 100 os relatórios retidos por principal/ambiente, incluindo expirados. Esse limite conservador exige uma política de retenção antes de uso contínuo.

Para permissões, no Kernel, `go test -work -race ./harness/permissions -run '^TestDomainMemory' -count=1` verifica disputa aprovar/negar, identidade, hash, paginação e replay local. Ainda faltam a sequência global, a autorização do executor, o receipt e a recuperação do efeito. Essas duas provas não emitem relatórios para o agregador nem liberam E2.

## Autoridade do serviço de dados · #67

O pin do Kernel passa a `4f3f227718c7abb6890c7c62baa4f6bde7fe69d9`. O MiddlewareAuth permanece em `6cdd7a0d4196200e5f9b4f96c8c75f0212ceaab3`. Os hashes e resultados anteriores pertencem aos respectivos trios de commits.

No Kernel, a falha ao gravar uma concessão ou um verifier invalida o acesso afetado. Depois do reinício o host precisa reenviar a ACL. O fluxo de `issue()` em `Tests/Harness/runtime/kernel-integration.mjs` registra o grant antes de enviar o novo verifier. A publicação usa a mesma conexão SQLite do preparo à entrega, com revalidação após o commit e reserva de escrita limitada a 250 ms. O limite da conexão normal permanece inalterado.

No checkout limpo do Kernel, os testes abaixo fazem parte da seleção de 28 testes de nível superior que passou no Darwin arm64 com detector de corridas. Os testes de publicação preservam arquivos sintéticos em diretórios privados e usam journal de rollback em memória.

```sh
GOPROXY=off GOTOOLCHAIN=go1.26.0 go test -work -race -mod=readonly -count=1 \
  ./internal/harnessauth ./harness/runtime ./harness/datastore \
  -run '^Test(AuthorityPersistence.*|PinnedPublication.*|StagedAuthorityMemory|DarwinIdentity.*)$'
```

A troca da geração de acesso do provider por outra conexão impediu a publicação da página antiga. A revogação SQL do agregado da fixture de workspaces impediu o próximo comando e preservou os bytes da projeção já confirmada. O teste de retomada de ACL usa a decodificação dos bytes anteriores. Ainda é preciso exercitar o reinício em processo separado e o WAL. O rig Linux agora distingue revogação por IPC administrativo e por mudança da autoridade SQL, antes da aplicação e depois do commit. A execução desses quatro casos entre UIDs diferentes ficou pendente nesse commit. O diagnóstico de identidade do Darwin continua recusando ativação quando a lista de grupos observável não permite comprovar isolamento.

## Execução isolada do Composer e testes Linux entre UIDs

A primeira prova focada de SERVICE-0005 passou no Wiki `e67ccbb1145f9d2b388600fc1d49b77158254318`, Kernel `4f3f227718c7abb6890c7c62baa4f6bde7fe69d9` e MiddlewareAuth `6cdd7a0d4196200e5f9b4f96c8c75f0212ceaab3`. A verificação independente com `validateComposerArtifact` confirmou os casos 01-01 a 01-06, bytes, identidade do trio, seed 20261102 e modo host_local. O SHA-256 de composer-service.json foi `25ffd927feb00ed25938fe7d1f3cbd44142df0a8d435dbcb8fe843c6b9f29439`. O nonce muda em cada execução. O arquivo dessa rodada só vale para esse trio.

O novo pin do Kernel é `0d26c419e60789be27e5cf87f57ad561b18cb86a`. O MiddlewareAuth permanece no mesmo commit. No Linux arm64 a verificação de ACL falhou com o tmpfs do Docker Desktop. O caminho interno com volumes locais ext4 novos passou depois da correção da permissão do diretório pai da fixture. O serviço verifica o diretório antes de abrir SQLite. O diretório de dados permanece em 0700. A reprodução usa apenas a imagem Alpine 3.21 local identificada pelo hash e requer autorização para descartar os recursos sintéticos da execução.

No checkout limpo do Kernel, com Go 1.26.0 e Docker local, execute o comando a seguir.

```sh
./script/test_cross_uid_linux.sh --disposable-fixtures sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab
```

O SHA-256 do binário foi `90f8ff93b91b7b186cfd47c37045826109da88f8350bbeb3704fefc2a26fbec6`. Os processos de serviço e cliente executaram com UIDs 65534 e 1000 e sem grupos suplementares. TestCrossUIDProcessIsolation passou com reabertura do WAL, interrupção e replay. TestCrossUIDStagedOwner passou com submissão autorizada, recusas de identidade, credencial, operação e ambiente e os quatro casos de revogação. Tanto via IPC administrativo quanto por SQL, a revogação anterior à aplicação preservou o inventário vazio. Após commit, a resposta foi bloqueada e a única gravação persistida permaneceu no inventário.

As execuções são locais. Permanecem pendentes o macOS descartável com UIDs diferentes, o CI exigido, o instalador de produção e a prova integrada cumulativa de #86. O script recusa testes pulados. Não habilita Ready nem altera os limites ou o workflow do CI.

## Prova focada de permissões

Use os mesmos pins, caches e diretórios privados do Composer. Com um diretório pai novo em `$TMPDIR`, rode

```sh
./script/test_new_harness_e2e.sh --stage E2 --surface service --only-service SERVICE-0006 \
  --report-dir "$TMPDIR/permissions" --retain-workdir
```

O runner compila e executa os testes do Kernel com `-race -tags nhpermissions` e inicia o cliente Node do Wiki com os quatro arquivos extraídos diretamente do commit testado. O host de teste aceita leituras em loopback. A decisão passa pela API privada de host. O relatório contém oito observações sanitizadas e o vínculo com os seis casos da RFC.

| Caso | Evidência exigida |
| --- | --- |
| 01-01 | O cliente do host usa a revisão e o hash do comando exibido. O receipt, o intent e a saída literal confirmam uma execução, inclusive após replay. |
| 01-02 | O subprocesso termina com a ação aberta. O novo host recusa as credenciais antigas e registra uma única transição para `not_resumable`, sem efeito. |
| 01-03 | Duas credenciais de aprovação disputam a mesma revisão. Há uma decisão e um conflito. |
| 01-04 | O host recusa o aprovador sem escopo de execução e rejeita a ação substituída antes de gravar a decisão. |
| 01-05 | O cliente R1 parte sem cache, lê 99 perguntas respondidas e duas pendências em páginas de 100 e 1. A decisão entre páginas entra uma vez via SSE inline. O cliente confere os 101 hashes e compara todos os registros com uma releitura. |
| 01-06 | A projeção conserva argv, cwd, pergunta e opções completos. O host detecta a substituição da ação e entrega a resposta literal ao nó vivo sob guarda de autorização. |

O teste não ativa rotas de produção nem cobre UI. A entrega ao nó é uma leitura repetível pelo mesmo receipt. O cliente de teste aceita eventos inline de permissões. O agregador exige os demais pares da etapa.

## Prova focada de workspaces

Use o mesmo ambiente e um diretório temporário curto para sockets Unix. O teste usa o Git instalado em `/usr/bin/git` e o Kernel com `-race -tags nhworkspaces`.

```sh
./script/test_new_harness_e2e.sh --stage E2 --surface service --only-service SERVICE-0007 \
  --report-dir "$TMPDIR/workspaces" --retain-workdir
```

O verificador exige as quatro provas de host, binding, Git e cliente R1. Cada prova usa sua própria base temporária. O teste de Git começa com um repositório registrado, um SHA aprovado e uma lista explícita de arquivos regulares e respectivos blobs. A raiz privada só admite o escritor confiável do host. O teste de leitura usa um adaptador HTTP de loopback sobre a consulta da sessão Unix autenticada. A guarda cobre o envio da resposta. Nenhuma rota de produção é instalada.

| Caso | Evidência exigida |
| --- | --- |
| 01-01 | Duas threads recebem branches e diretórios distintos no mesmo commit. O inventário reaberto contém duas leases ativas vinculadas a dois receipts confirmados. |
| 01-02 | Um lock de referência provoca falha real do Git. O serviço verifica o inventário, confirma a falha e libera a reserva. Repetir o mesmo comando devolve o receipt original. Uma nova tentativa com outro ID funciona. Em outra operação, a confirmação falha após o checkout. Ao reabrir o banco, o host confirma o resultado físico antes de concluir a intenção pendente. |
| 01-03 | A lease ancestral bloqueia o pedido de uma subpasta. Uma reserva ainda incerta continua ocupando a raiz e a vaga. |
| 01-04 | O host rejeita branch inválida, caminho com travessia, SHA sem aprovação, filtros locais e credencial de outra thread. O hook instalado não roda e o checkout não copia o arquivo de ambiente. A adulteração do efeito impede a leitura. |
| 01-05 | Após reabrir o banco, o cliente sem cache recebe uma lease de projeto e dois projetos em três páginas. Uma mudança de settings entre páginas é aplicada uma vez e deduplicada. A releitura confere o inventário inteiro. Outro escopo recebe duas recusas. |

A prova cobre reabertura do banco sob o mesmo host. Não habilita reanexar descritores após perda do host nem usar um repositório externo onde outro processo possa trocar arquivos durante o Git. A política para esses diretórios permanece fechada.

## Probes avulsos de providers, memória e diagnósticos

O comando abaixo roda cada integração em série com prazo de 180 segundos por serviço. Use checkouts limpos nos pins de `e2-dependency-pins.json`, caches Go locais já populados, Go 1.26.0, Node, cc e Swift 6. O binário do provider tem pin de Darwin arm64. O teste do owner Unix precisa de usuário sem privilégios e caminho curto para o socket. Use uma raiz temporária privada nova. O comando preserva as fixtures sintéticas e os snapshots locais. Compartilhe somente os resumos `*.partial.json`.

```sh
export POCKETKERNEL_NH00_ROOT MIDDLEWAREAUTH_NHTEST_ROOT
export GOMODCACHE="$(go env GOMODCACHE)" GOCACHE="$(go env GOCACHE)"
export TMPDIR="$(mktemp -d /tmp/nh.XXXXXXXX)"
node Tests/NewHarnessE2E/service-probes.mjs --report-dir "$TMPDIR/p"
```

Para repetir uma integração, acrescente `--only-service SERVICE-0013` ao comando com um diretório de saída novo. Saída zero confirma somente as observações parciais. Saída 1 registra falha de execução e mantém os demais serviços em execução. Saída 2 indica erro na configuração inicial. O verificador exige os testes nomeados, incluindo os subtestes JS e Swift, e rejeita skips. Os resumos incluem os três SHAs e os hashes de schema, matriz e fixtures, com `gate_passed=false`. O agregador continua exigindo a matriz cumulativa completa.

| Serviço | O que a prova observa | Pendência principal |
| --- | --- | --- |
| 0003 | MiddlewareAuth em processo separado, LM Studio de loopback, troca de conta, recusas antes de spawn, snapshot e SSE em JS e Swift | CLI de agente autorizado e host instalado |
| 0013 | Captura com perda de confirmação, journal interrompido, CAS, replay e leitura por descritor sob grants de thread e projeto | Autoridade de captura e proteção da árvore em produção, integração final do cliente |
| 0016 | Host privado, falha isolada da ponte, prévia e bytes aprovados, truncamento, revogação e replay | Na rodada avulsa, ainda faltava a decisão da #85 sobre o recorte de logs no E2 |

O teste de negociação usa um único listener. Confere major e schema em capabilities, recusa a requisição sem credencial com 403, recebe 426 para major incompatível e verifica o legado antes e depois da recusa. A revisão, a sequência e a quantidade de snapshots ficam intactas após as negativas. Em outro processo, a fachada JS recebe um log sintético maior que o orçamento e um evento opcional desconhecido. A prévia e o registro salvo contêm somente os campos permitidos. O stdout precisa conter só o hash do arquivo de saúde aprovado pelo Kernel e o stderr fica vazio. A prova verifica a exclusão dos logs na versão atual. A exportação negociada de logs fica para uma etapa futura.

Em 0016, `recovered_export_after_restart` exige uma exportação confirmada em SQLite e encerramento do subprocesso antes da entrega do recibo. O processo seguinte reabre o banco, confere o recibo original em duas repetições e verifica que o único arquivo aprovado preserva conteúdo, inode e data de modificação. Aprovações revogadas e de outro principal são recusadas.

O cliente JS de diagnóstico R1 lê a primeira página e abre o SSE autenticado no host privado antes da mutação. Recebe o evento 4 depois da sequência 3 de outro módulo, termina o snapshot e repete o evento ao reconectar desde a sequência 2. A projeção aplica a mudança uma única vez. O cursor interno de varredura fica no servidor. Apenas o ID de um evento válido avança o cliente. O serviço recusa o cursor de outro principal e encerra o stream quando a credencial é revogada. A negativa da própria credencial descarta a projeção. O registro público, o filtro de run e a negociação para exportar logs seguem pendentes.

Em 0013, `authorized_writes` exige dois grants distintos de `memory.write` para projeto e thread. O mapeamento exige também `context.read` sobre a sessão v1 de origem. Um processo JS privado roda a fachada real sem receber bearers e confere a identidade do diretório de trabalho com o descritor herdado. A sessão fica fora do recall antes do mapeamento. Depois, só o destino autorizado recebe o histórico e o arquivo original permanece idêntico. A segunda edição concorrente da nota conflita sem gerar um segundo evento. A reserva SQLite protege o vínculo até a publicação. Uma escrita no filesystem pode sobreviver ao cancelamento do cliente. A árvore exclusiva usada na prova não habilita escrita em produção.

Em 0013, duas leituras autorizadas conferem a ordenação de mensagens empatadas, os hashes dos trechos e a proveniência histórica. O conteúdo não concede permissões de escrita ou execução. Ainda falta conferir a montagem do prompt no consumidor. A prova de paginação grava 101 notas com uma credencial separada. Durante a paginação de 50 + 50 + 1 notas ela grava outra, reaplica o evento duplicado e confere o estado com uma segunda leitura de 100 + 2.

### Providers em macOS e Linux e raiz física

O runner Darwin exige a recusa explícita da execução sem suporte em `sealedexec`. A prova de agente macOS da CI usa um executável sintético provisionado pelo root em diretório protegido e um build exclusivo de teste. A prova Linux usa um namespace sem rede. No Mac, o teste intercepta a inferência e verifica o destino, sem afirmar isolamento de rede pelo sistema operacional. Em 0007, o ledger aceita 120 bytes em `base_branch` e recusa entradas maiores inclusive em reset antes de consultar o guard ou gravar. O schema de settings admite 4.096 bytes. O limite operacional de branch segue em 120.

Para conferir o CLI sintético no mesmo SHA do Kernel, use `node Tests/NewHarnessE2E/agent-ci-proof.mjs ID_DA_EXECUCAO` com o `gh` autenticado no GitHub. A verificação exige uma execução manual concluída com sucesso de `runtime-e1.yml`, o job Linux da mesma tentativa, a etapa de isolamento e os dois testes. O resumo inclui o digest do ELF compilado pelo job. A conta A deve concluir a chamada em voo após a seleção de B e o prompt seguinte deve usar B. Conta estrangeira, provider inválido, binding adulterado e versão fora da lista impedem o lançamento. A divergência no retorno de `--version` bloqueia o app-server. A opção `--both` exige ainda o agente macOS e o catálogo misto nas duas plataformas. O comando de serviço com `--only-service SERVICE-0003` exige esse resumo fixado junto com a execução local do owner. Use `TMPDIR=/tmp` se o caminho do socket Unix exceder o limite do Darwin. O runner cria um diretório privado. O teste do owner aceita somente os dois marcadores esperados do cliente e limita a leitura de cada linha a 128 bytes. Os clientes JS e Swift paginam e retomam o stream. Em processo separado, o owner cai depois do commit e antes do ACK. Duas retentativas após a reabertura recuperam um único recibo e binding sem repetir o adapter. O bearer anterior e a consulta de outro principal são recusados. A lista de versões de produção continua vazia.

Em 0007, o host provisiona os três diretórios em uma única transação e retém os descritores originais. Na prova por socket Unix, trocar o diretório antes da preparação ou durante a espera pelo commit impede uma nova lease. A troca após o commit suprime a publicação. A reabertura sem os descritores não permite repetir o registro nem a preparação. A reabertura com o conjunto original preserva os receipts. A comparação de componentes e inodes só vale nos instantes verificados. Operações Git ainda exigem proteção contra alterações concorrentes durante o uso dos arquivos.

### Escopo das provas de decisão e memória

Em 0013, `journal_stage` exige quatro testes no Kernel. O primeiro journal de uma área de projeto vazia usa duas concessões de escrita e um descritor retido. O Kernel registra a intenção com o hash do comando e o do journal antes da criação exclusiva do arquivo. A revogação, a troca da associação ou do diretório e a reabertura com intenção pendente bloqueiam a continuação. Essa reserva permanece isolada do caminho com confirmação.

A prova privada com ledger v2 inicia outro namespace vazio para cada combinação de escritor e interrupção. O Kernel reserva o comando e o efeito antes de criar o journal. O worker JS ou Swift calcula as sessões usando o mesmo redutor da captura local. O Kernel valida o lote completo e cria os arquivos com exclusividade. A prova exige os seguintes resultados.

| Observação | Verificação |
| --- | --- |
| `capture_files` | Escrita por descritor, interrupção entre arquivos e recusas de substituição, links, objetos inesperados e saídas inválidas |
| `committed_replay` | JS e Swift em processos separados, com a mesma revisão de código. Após perda do ACK, mesmos IDs e uma única mensagem. Após falha no commit do recibo, confirmação só depois de conferir em disco o resultado completo |
| `reconciliation_writer_reserved` | Uma conexão SQLite concorrente impede inspeção, e a reconciliação impede outra escrita até confirmar o recibo |
| `reconciliation_denials` | Intenção incompleta, credencial revogada, troca da associação, geração divergente, sessão adulterada, ledger local ausente e cancelamento mantêm o recibo pendente |

A [decisão privada de reconciliação](../../../Tests/Harness/memory/RECOVERY-CONTRACT.md) permite retomar somente o primeiro lote com intenção íntegra, comando original, dois grants vigentes, vínculo e geração inalterados e escritor exclusivo. A prova de projeção usa um cliente JS privado com cache vazio, mantém as páginas incompletas fora da leitura e aplica o evento repetido uma vez. O transporte de produto, a paridade completa e os lotes posteriores permanecem pendentes.

Em 0006, `local_snapshot` mede o fluxo anterior sem receipt. A prova `decision` usa o novo host com o ledger e a escrita no stream global da thread. O teste disputa uma aprovação e uma negação, confirma apenas uma delas, depois exercita uma aprovação e uma negação em solicitações independentes. O total esperado é de três receipts, três eventos de decisão na thread e zero eventos de receipt no ambiente. A consulta após reabrir o banco e a autoridade precisa do comando original e de uma credencial de aprovação vigente. O teste também força falha de gravação do receipt e verifica rollback. Nenhum callback é executado. A paginação local continua separada da sequência global.

Em `effect`, o host consome uma aprovação junto com a intenção e a outbox. O único comando suportado é `printf %s TEXTO` em `.`, implementado com uma escrita literal de até 512 bytes num pipe anônimo. Não há shell nem acesso a arquivos do workspace. O host revalida a autorização depois de confirmar `started`, sob reserva do SQLite. A prova exige uma escrita, replay sem nova escrita, receipt recuperado após reabrir o banco e cinco recusas sem saída. A falha de escrita leva a `uncertain`. Uma falha ao confirmar o resultado mantém `started`. Nenhum desses estados permite repetir o efeito. Em outro teste, o processo que registrou uma solicitação encerra com o callback ainda ativo. Com credenciais novas, a tentativa de resposta grava apenas a transição para `not_resumable` e seu evento, sem aprovação ou intenção.

Em `global_snapshot`, três páginas congeladas atravessam duas decisões. O replay percorre cinco frames, ignora três do runtime, aplica os dois de permissões e descarta a repetição dos dois. O host revalida a autoridade até a entrega síncrona. A primeira página verifica todo o histórico da thread em lotes de até 100. Cada leitura de eventos verifica os vínculos da janela percorrida. Essas provas usam portas internas do Kernel. O cliente R1 e a exibição integral de perguntas seguem pendentes.

Em 0013, `kernel_project_read` exige a passagem de cada subteste de `TestInheritedProjectRecall` com a tag `nhmemory` e detector de corridas. O Kernel resolve a associação no SQLite e mantém os dois grants até a entrega síncrona. O worker Node confere o dispositivo e o inode do FD 3 e usa o leitor C do mesmo commit. Só os cinco arquivos necessários são materializados a partir do Git. A árvore sintética fica sob controle do teste. A integração ainda precisa de uma autoridade que proteja a árvore de leitura em produção. O callback mantém o escritor do runtime ocupado durante a leitura e a entrega, com prazo máximo de cinco segundos. O limite privado de resposta é de 128 KiB.


A observação `bound_descriptor` de 0013 exige a execução adicional de `TestDescriptorBoundProjectRecall`. O Kernel retém um descritor somente leitura e seleciona o worker configurado no provisionamento. A prova troca dois projetos autorizados, recusa o callback legado e revoga e refaz a associação ao mesmo projeto enquanto o worker prepara o resultado. A mudança de geração impede a entrega antiga. Também são obrigatórios os testes de instalação parcial, de descritor sem permissão de leitura e do limite de bytes com `io.Copy`. A produção ainda precisa garantir a origem da árvore e impedir escritas e trocas de montagem durante a leitura.


### Perguntas e configurações com provider no host privado

Em 0006, o snapshot global preserva a pergunta literal, as opções, a identidade, a revisão e o hash. O host exige o produtor original e uma credencial de decisão com escopo `approve` na mesma thread. O teste registra texto e opção no nó correto, recupera o receipt após fechar o handle e confirma que a resposta não gera aprovação nem efeito. A leitura pelo consumidor vivo exige o vínculo original do produtor e uma credencial de leitura até a entrega. A UI fica para E4.

Em 0007, uma segunda base isolada recebe uma seleção por adaptador offline e escritor real do provider. O owner Unix usa esse binding nas configurações do ambiente e do projeto. O reset herda o ambiente. Um override completo sem binding elimina o valor anterior. O teste distingue revisão 6 do ledger, revisão 3 de configurações e sequência 7 de eventos. Revogar entre a resolução de uma duplicata e a publicação bloqueia a resposta. Uma nova concessão não reativa a seleção antiga em receipts, páginas congeladas, leases ou replay. A prova exige também os testes de disputa de CAS, escopo, schema antigo e plano de consulta SQLite. A divergência de limite de `base_branch` continua aberta.

### Reenvio de memória e origem dos artefatos

Na captura v2 de 0013, uma chave de ingestão só identifica um reenvio quando sessão, tipo de evento, texto e metadados de provider e modelo coincidem. Campos ausentes equivalem a valores nulos persistidos. O horário e a sequência ficam a cargo do store. A checagem ocorre sob o lock de escrita antes de persistir a intenção do lote. O teste entre processos perde a confirmação, repete o conteúdo e então envia um lote cujo último item conflita. A sessão, a sequência e o receipt precisam ficar intactos. Execute `sh Tests/Harness/memory/run-swift-tests.sh` no macOS para validar a interoperabilidade. A v1 mantém o comportamento anterior. Metadados Unicode truncados por versões antigas podem divergir do reenvio completo e exigir reconciliação.

Nos probes integrados de 0003 e 0016, os metadados VCS do MiddlewareAuth precisam apontar para o SHA fixado e uma árvore limpa. No Darwin arm64, os dois também exigem o SHA-256 previsto do executável antes de chamar o host de teste. O arquivo privado de diagnóstico precisa coincidir byte a byte com um único JSON compacto seguido de LF. Chaves duplicadas, dados anexados e UTF-8 inválido são recusados sem reproduzir o conteúdo no erro. A extensão de logs permanece pendente.

### Contratos e macOS nos pins de E2

Para validar contratos isoladamente, use `--stage E2 --surface service --only-service CONTRACT-00 --report-dir DIRETORIO_NOVO --retain-workdir` no runner. A seleção executa as nove verificações de contrato e regressão, mantendo seus prazos originais.

A execução manual de `new-harness-e1.yml` com `inherited_e2=true` executa a regressão Linux e dois jobs independentes em macOS nos pins de E2. O grupo de serviços usa macOS 26 e Xcode 26.6 e verifica o leitor do Composer com `--probe` antes do contrato, dos seis serviços integrados (incluindo o runtime herdado) e do probe parcial de diagnóstico. A verificação exige que a plataforma recuse escape da raiz, symlink e hardlink. O segundo job executa as superfícies macOS e web em macOS 15 com Xcode 16.4. O resultado dessas execuções independentes não aprova o gate cumulativo. Sem o parâmetro, o workflow preserva E1. Os jobs de E2 publicam o resumo da execução no log do Actions. Os arquivos brutos ficam no runner efêmero, portanto o resumo não serve como entrada do agregador cumulativo.

### Memória e diagnóstico com autorização privada

O caminho de 0013 envia a pergunta original do compilador ao processo Node por stdin. O Kernel valida o hash dessa pergunta, a origem dos trechos, as identidades e o namespace. O transporte só anexa histórico como dado do usuário, antes da pergunta. O contexto textual de exibição não entra nas instruções. A verificação inclui o corpo recebido em loopback, reuso de outra pergunta, bloqueio de redirecionamento e supressão de erros que repetem texto privado.

O host de teste autoriza uma única tentativa de entrega enquanto mantém a guarda de leitura. A autorização vincula a pergunta, o conteúdo preparado, o modelo e o cliente de destino. Cópias do prompt compartilham o vencimento. Após o retorno, o transporte rejeita até uma nova tentativa de obter autorização para o objeto retido. A chamada local só confirma o recebimento e não espera inferência. Pelo MiddlewareAuth, o histórico exige contrato de saída estrito para evitar o caminho que pode registrar o erro original do provedor. O teste usa loopback e não habilita entrega em produção.

Para notas de projeto, o host provisiona um diretório privado por principal. Cada leitura exige o mesmo grant de projeto, com `context.read` e `memory.personal.read`. A prova usa os processos JS de escrita, leitura e projeção com o Kernel mantendo autorização por entrega. Abre duas páginas, insere uma terceira nota entre elas e repete o evento. Verifica também que um segundo principal autorizado no mesmo projeto não recebe as notas, o cursor ou os eventos do primeiro. O caminho privado ainda depende do controle da árvore pelo provisionador e não substitui registro ou transferência aprovada.

Para o primeiro lote completo e arquivado, os testes JS e Swift também interrompem a entrega do recibo após o commit da reconciliação. O processo seguinte reabre o store e exige o mesmo recibo, efeito e resultado. Confere os bytes, inode e data de alteração da sessão e falha se o redutor voltar a executar. Uma intenção incompleta continua pendente.

Em 0016, a validação do bridge exige 200 com autorização sintética válida e 401 com a inválida na mesma rota protegida, além de recusar um ambiente inseguro. O teste usa descritores privados e o executável verificado no diretório controlado. Ele não comprova resistência à substituição do binário por outro processo com o mesmo UID.

Em 0016, `POST /v1/harness/query/diagnostics.snapshot` foi ligado somente no listener privado do teste. A opção `include_logs=true` mantém o relatório congelado sem texto livre e registra `truncated=true`. A prova compara o arquivo com a prévia autorizada e exige que uma projeção incompleta continue sendo rejeitada. O adapter não coleta logs. Enquanto faltar autorização de run, um UUID em `run_id` retorna 403 e um valor nulo retorna 400, sem consulta de ambiente como fallback.

Antes de encerrar cada job, `auditE2Group` confere os arquivos no próprio runner. O grupo de UI exige os quatro pares de legado e runtime para web e macOS. O grupo de serviços exige contrato, runtime e as quatro integrações com verificadores de artefatos. A auditoria recusa revisão divergente, evidências parciais e pares duplicados ou ausentes. Seu resumo contém `gate_passed: false` mesmo quando todas as verificações locais do grupo passam. Só o agregador cumulativo pode aprovar a etapa.

### Árvore imutável, clientes de notas e aprovação de diagnóstico

A prova privada de 0013 tem dois modos. A execução local testa a recusa de um diretório pertencente ao próprio leitor, mesmo que a associação e as credenciais estejam válidas. Nesse modo `immutable_cross_uid` fica falso. No job de serviços do Actions, `script/provision_immutable_recall_ci.sh` prepara duas árvores sintéticas em um Mac descartável. O script usa privilégios somente nos utilitários do sistema que criam e publicam a árvore. Compilador, Kernel, Node e leitor C executam com o UID do runner. Não provisionar esse diretório na máquina de desenvolvimento.

O host abre um descritor por projeto. O leitor confere o dispositivo APFS local, propriedade efetiva, ausência de ACL estendida, grupo, modos 0550 e 0440 e link único para cada sessão que lê. O teste exige que o leitor não consiga abrir a sessão para escrita e que um descritor do projeto vizinho seja recusado. Repete a consulta nos dois projetos com o mesmo texto de busca e verifica os trechos e hashes. O resultado vale para a árvore publicada. O publicador confiável ainda precisa sincronizar a captura com a publicação, proteger os executáveis e impedir mudanças privilegiadas na árvore e nas montagens.

O probe compila o redutor Swift da aplicação e compara sua reconstrução com a do cliente JS. Cada processo começa com cache vazio, consome duas páginas do produtor de notas e incorpora uma mutação concorrente uma única vez. O descarte do escopo é definitivo. Para executar as negativas do worker separadamente, use um diretório privado novo em `dest`.

```sh
swiftc -swift-version 6 -parse-as-library \
  Sources/PocketWikiMac/Services/Harness/Memory/PrivateMemoryProjection.swift \
  Tests/Harness/memory/ProjectionUniqueJSON.swift \
  Tests/Harness/memory/ProjectionWorker.swift -o "$dest/projection-worker"
PK_MEMORY_PROJECTION_SWIFT="$dest/projection-worker" node --test Tests/Harness/memory/swift-projection.test.mjs
```

Em 0016 o cliente JS compara a consulta autenticada com o estado reconstruído via SSE e paginação. A repetição preserva o ID do relatório. O ID da prévia truncada difere do da prévia completa, mesmo quando o corpo coincide. O cliente entrega ao host de teste apenas o ID, SHA-256 e tamanho. O host fixa os bytes esperados de forma independente, detém uma credencial de aprovação separada e escolhe o destino. A prova verifica arquivo único, modo 0600, conteúdo exato e um único efeito concluído no ledger. Ela recusa alterações, troca de titular, prévia desatualizada e aprovação revogada. A rota de confirmação existe apenas na fixture. Não há aprovação automática no produto nem envio de logs por esse caminho.

Na prova com o Kernel, `ProjectNotesSession.DeliverFrom` verifica a autorização a cada frame entregue aos redutores JS e Swift. Entre duas páginas com fronteira 2, o escritor edita uma nota com `expected_revision=1` e cria uma terceira nota. A repetição do lote precisa preservar três notas, revisão global 4 e revisão 2 da nota editada no conteúdo e no namespace. O teste também recusa a leitura após revogação e o compartilhamento entre titulares.

O runner entrega a revisão e o SHA-256 esperados do MiddlewareAuth ao host de teste. Antes de iniciar o processo, o Kernel verifica modo 0500, titular, link único, tamanho de até 32 MiB, digest e metadados Go da mesma abertura sem seguir links. A prova de bootstrap exige recusa de pin de fonte ou binário divergente, substituição prévia e symlink antes de chegar ao executor. A última comparação de identidade com o caminho ainda depende do diretório controlado até o exec.

O [ensaio de logs estruturados](proposta-diagnostico-logs.md) usa o evento do ledger em memória depois da reconstrução do estado. O contrato 1.0 e os bytes exportados continuam iguais.

As duas execuções continuam parciais. A verificação de cada grupo no Actions conserva os dez pares anteriores e não transforma as observações acima em aprovação da etapa.

### Captura confirmada e leitura por outro UID

O probe 0013 exige que os redutores JS e Swift sobrevivam a duas interrupções. A primeira ocorre após arquivar a intenção, antes do recibo. A segunda perde o ACK após reconciliar o efeito. O processo seguinte reabre o ledger e consulta o recibo. O [contrato privado de recuperação](../../../Tests/Harness/memory/RECOVERY-CONTRACT.md) descreve a transferência ao leitor.

Localmente, a cópia privada de teste permite verificar os bytes e o resultado do recall. O host recusa tratá-la como árvore imutável. Somente o workflow no Mac descartável exige também os dois subtestes `published_cross_uid`, publica os bytes da sessão efetivamente capturada e verifica a recusa de alteração do recibo, troca de conteúdo com mesmo tamanho e mudança de geração. A saída pública contém somente os nomes dos dois clientes que passaram. A prova com duas árvores sintéticas independentes continua cobrindo a separação de projetos.

No probe 0003, o cliente Swift de teste encerra com falha se o stream terminar antes da barreira de prontidão. Após a revogação, o fechamento continua obrigatório. O runner usa uma lista fechada de etapas para distinguir falhas do compilador, da barreira inicial e da revogação sem imprimir dados do processo. Os limites de compilação e execução do cliente permanecem em 20 e 70 segundos.

### Diagnóstico isolado de providers e saída do bridge

Para investigar o cliente Swift com os mesmos pins da matriz, execute na branch de trabalho publicada o comando abaixo.

```sh
gh workflow run new-harness-e1.yml -R irinery/pocketwiki --ref codex/e2-consolidacao -f provider_only=true
```

Esse modo usa o runner de serviços macOS 26 e executa apenas `SERVICE-0003`. A auditoria `provider-only` relê os bytes do artefato, verifica a identidade e devolve `gate_passed=false`. O modo prevalece se os dois parâmetros forem enviados juntos. Use somente `inherited_e2=true` para executar os dois grupos.

Antes de `READY`, o cliente Swift sinaliza etapa e causa por código privado de saída. O Go converte o código em rótulo estático e o Wiki aceita somente combinações conhecidas do subteste Swift. O host continua descartando stderr. A captura do snapshot consulta cada par de provider e conta uma vez por fase de leitura na mesma transação. A página e a publicação consultam a autorização novamente.

A prova parcial de `SERVICE-0016` exige também `TestManagedBridgeChildExitBeforeBootstrap`. O filho anuncia uma porta sintética por FD 3, confere que o FD 4 ainda está vazio e encerra. Um listener de teste reocupa a porta antes da tentativa de envio. O probe precisa falhar sem abrir nenhuma conexão TCP. O teste cobre a saída do filho e a ausência de fallback. A substituição do executável entre a verificação e o lançamento por caminho continua fora dessa prova.

### Auditoria das provas parciais de memória e diagnóstico

Use `gh workflow run new-harness-e1.yml -R irinery/pocketwiki --ref codex/e2-consolidacao -f partial_only=true` para executar apenas os dois probes no macOS 26 hospedado. Se múltiplos modos forem solicitados, a prioridade é `provider_only`, `partial_only` e por fim `inherited_e2`. A execução normal dos dois grupos continua exigindo ambos os probes.

No macOS hospedado, acrescente `--evidence-only` à seleção isolada de SERVICE-0016 para gerar apenas evidência parcial versão 3. Esse artefato vincula as observações aos cinco casos, ao nonce e à identidade dos checkouts. O runner calcula o SHA-256 antes da gravação, relê em modo 0600 e emite o resumo só dos bytes verificados. Esse modo fica reservado à investigação e o artefato parcial fica fora do agregador.

Os relatórios parciais versão 2 de `service-probes.mjs` vinculam os SHAs e hashes do checkout, seed, modo de autenticação, tempo de execução e pendências às observações exatas. O produtor valida os dados antes de escrever e confere os bytes do arquivo 0600 ao reabri-lo sem seguir links. Somente resumos sanitizados saem do runner. Um relatório parcial nunca aprova o gate.

O probe 0013 exige duas novas interrupções em cada redutor, imediatamente após a intenção completa e após a primeira de duas sessões. O [reenvio autorizado na #82](../../../Tests/Harness/memory/RECOVERY-CONTRACT.md) exercita também os clientes JS e Swift em processos novos, o ledger do Kernel e a recusa de adulteração entre aplicação e confirmação. A evidência `capture_resume.exclusive_writer` exige contenção em descritores independentes e reserva mantida durante a operação. O teste rejeita também adulteração após o commit. O teste de uma sessão envia o primeiro comando pelas duas fachadas, perde a resposta, reabre o store e usa o mesmo recibo para consultar o conteúdo pela fachada JS. O ACK exige uma nova validação da autoridade vigente antes da entrega. A aprovação se restringe ao primeiro lote em árvore isolada e não ativa a escrita em produção.

No probe 0016 local a árvore do executável pertence ao usuário do teste. O modo hospedado recebe o binário verificado por stdin, instala uma cópia nova pertencente ao root sob `/private/var` e confere os ancestrais, o modo, o hash e a revisão antes da chamada. Só os utilitários do sistema usados no provisionamento rodam com privilégio. A garantia cobre a substituição pelo cliente sem privilégio sob montagens e host confiáveis. O teste não cobre um atacante com privilégios de administrador. A expiração da prévia e a retomada da exportação têm verificações independentes. O contrato 1.0 segue sem extensão de logs.

Na prova privada de #85, o seletor fixa o relatório, o SHA-256, o tamanho, o destino, o ID do comando e a revisão aprovada. O cliente JS submete `diagnostics.export` em `POST /v1/harness/commands` e compara o recibo e o resultado reabertos por HTTP. A primeira resposta é 202 e o reenvio do mesmo comando retorna 200 com o mesmo resultado e um único efeito. O teste exige recusa de revisão vencida, principal alheio e credencial revogada. Os caminhos HTTP existem apenas no servidor de teste. A aprovação vem de uma credencial separada do host.

### Validação de SERVICE-0016 no E2

A decisão da #85 aceita o comportamento 1.0 para o caso 01-03. O relatório omite logs e indica `truncated=true` quando eles são solicitados. A prova verifica o limite em bytes, a exclusão de conteúdo fora do contrato e a igualdade entre a prévia aprovada e o arquivo exportado. O wire 1.0 continua fechado. A proposta 1.1 segue para uma etapa futura. Um `run_id` válido continua recebendo 403, e `null` recebe 400. A negativa de run preserva os caches da sessão e permite a consulta seguinte do ambiente.

Para validar o shard de diagnóstico da revisão candidata no macOS hospedado, use os checkouts e pins do E2 e um diretório de saída novo com pai existente.

```sh
PK_DIAGNOSTICS_IMMUTABLE=1 node Tests/NewHarnessE2E/runner.mjs \
  --stage E2 --surface service --only-service SERVICE-0016 \
  --retain-workdir --report-dir "$report_dir"
```

O artefato de serviço é `diagnostics-service.json`. A auditoria deve conferir os bytes, digest, nonce, identidade e observações antes de aceitar o par `SERVICE-0016/service`. O modo `--evidence-only` continua gerando evidência parcial versão 3. A execução isolada verifica apenas o par selecionado. A validação cumulativa aguarda a execução no CI.

### Exportação privada de uma sessão de memória

A decisão da [#83](https://github.com/irinery/pocketwiki/issues/83) vale somente no host de teste. A prova `approved_export` começa com uma sessão do primeiro lote confirmado. O processo de redação recebe uma sessão já verificada e o namespace autorizado. Ele não recebe credenciais, destino ou nota pessoal. O pacote portátil conserva IDs de escopo e sessão, ordem, papéis e timestamps. Usa uma chave de ingestão derivada por SHA-256, exclui os metadados de modelo e provider e substitui o texto de prompts, respostas e mensagens pelo literal `[redacted]`. A importação reproduz essa estrutura sem recuperar o conteúdo original.

O host exige autorização de leitura de projeto e thread e uma credencial de aprovação separada. A decisão identifica o principal, ambiente, projeto, thread, a captura, a identidade do diretório de destino, o nome escolhido pelo host, a quantidade de bytes e o SHA-256 da prévia sanitizada. A entrega exige os mesmos bytes e a mesma autorização vigente. O destino é privado e a criação exclusiva. A aprovação é consumida antes da tentativa de criação. Se o destino já existir, seus bytes ficam intactos. Se o cancelamento chegar após a gravação, a cópia pode existir e a mesma aprovação não admite uma segunda tentativa. A trava de uso único vale para a vida do host de teste. A credencial separada comprova aprovação independente da leitura para o mesmo titular. A prova não exige dois usuários distintos.

O teste de portabilidade da fachada JS também exclui a nota pessoal, mesmo quando ela já existe no store. Esse teste isolado continua registrando a falta de autoridade de exportação. Somente o probe que executa os casos do Kernel pode registrar a aprovação privada. A autorização da #83 não instala um seletor de destino ou uma rota de exportação no produto.

Para conferir o formato e a importação com a fachada real, execute `node --test Tests/Harness/memory/owner-export.test.mjs`. A verificação de autoridade faz parte de `SERVICE-0013`.

### Verificação integrada da memória no E2

O job de serviços de `inherited_e2` executa o comando abaixo em macOS arm64 descartável, com os caches Go do job, dependências fixadas e diretório de relatórios privado. O script de provisionamento recusa o uso na máquina de desenvolvimento.

```sh
published=$(sh script/provision_immutable_recall_ci.sh)
PK_RECALL_IMMUTABLE_PARENT="$published" ./script/test_new_harness_e2e.sh \
  --stage E2 --surface service --only-service SERVICE-0013 --retain-workdir --report-dir "$reports/0013"
```

O runner inicia uma execução nova. A prova `e2-service-0013/memory-service.json` vincula o nonce do caso, o prazo, as seis identidades e os grupos de observações aos testes 01-01 a 01-05. O agregador relê o arquivo pelo descritor e verifica o SHA-256, os bytes canônicos e a presença de todas as observações, inclusive leitura imutável entre UIDs. Um arquivo `.partial.json` não serve como entrada. O resumo do job inclui apenas identificadores, hashes e resultado do grupo. Apenas o agregador da matriz inteira pode aprovar o E2.

Em 01-05, cada gravação de nota passa pela autorização do Kernel. O cliente JS e o Swift recebem as mesmas páginas de 50, 50 e 1 notas. A nota 102 é gravada após a primeira página, e o evento é entregue três vezes ao longo da montagem e do replay. O inventário final deve coincidir com nova leitura de 50, 50 e 2 notas. O teste falha se o binário Swift estiver ausente. O escopo de exportação continua restrito ao teste, sem notas pessoais.

O probe separado de diagnóstico exige 101 componentes persistidos, páginas de 100 e 1, mutação entre páginas e comparação com a releitura após replay. O relatório limita a prévia a 100 componentes e informa truncamento. O teste também exige que a revogação encerre o acesso e descarte o cache. O contrato 1.0 continua fechado.

A prova de isolamento 1.0 usa uma resposta 401 sintética com corpo maior que 1 KiB no descritor do bridge e os mesmos canários no stdout e stderr do processo filho. O host recebe apenas o status. Um evento de outro módulo com os mesmos valores é persistido no SQLite e excluído do stream de diagnóstico. A consulta com e sem pedido de logs deve produzir os mesmos bytes para o relatório e IDs distintos, com truncamento apenas quando solicitado. O arquivo aprovado tem modo 0600 e bytes idênticos aos da prévia. O reenvio do comando conserva um único efeito. Esse teste cobre a omissão no protocolo 1.0. Não demonstra leitura de um formato futuro de logs nem concede acesso a um run.

Em #81, JS e Swift são clientes de captura. O recall dos textos publicados usa o leitor Node e C em ambos os casos. O preflight exige o ancestral privado do leitor com modo 0700, os diretórios de root com modo 0550 e o mesmo dispositivo. O leitor revalida os descritores, APFS local, ACLs e metadados. O sinal `ACTIVATE` autoriza a entrega dos arquivos sintéticos ao UID. Revogação antes desse sinal impede a entrega. Após o sinal, o Kernel pode recusar o acesso pela API, mas não desfaz uma cópia já entregue ao UID. A garantia depende da auditoria no runner de origem. O digest isolado de um arquivo fornecido por terceiros não atesta sua execução.

### Auditoria conjunta dos arquivos do E2

Com `gh workflow run new-harness-e1.yml --ref codex/e2-consolidacao -f same_host=true`, o runner de serviços macOS 26 também executa as interfaces macOS e web com o mesmo checkout. A regressão Linux usa os mesmos pins e confere o rig antes que a instalação substitua dependências Darwin versionadas. Os modos individuais de provider ou probes têm precedência.

A auditoria lê os dois grupos localmente e chama o agregador cumulativo sobre os arquivos originais, sem transportar os traces ou anexos privados entre jobs. A execução anterior aceitava a ausência de `SERVICE-0016/service` como evidência parcial e mantinha `gate_passed=false`. Com o recorte da #85 definido, `same_host=true` deve exigir os 12 de 12 pares cumulativos, incluindo `SERVICE-0016/service`, nos mesmos SHAs e com zero skips. A confirmação depende do relatório do agregador e da revisão do gate.

O job conjunto grava o resultado original do agregador em `nh-inherited-e2/gate.json` com modo 0600 no runner. A linha JSON com `review=E2` conserva a identidade, o SHA-256 desse arquivo, os doze resultados, os dez JUnit conferidos byte a byte e os tamanhos e hashes dos nove logs de contrato, do trace legado e do dump de receipts e eventos. Os arquivos privados ficam no host efêmero até o fim do job. A revisão posterior pelo resumo permite conferir os hashes e os resultados, sem acesso aos anexos brutos. Confira também a regressão Linux na mesma tentativa.

Na prova de SERVICE-0003, a partir do Kernel `4f99883`, os três testes com MiddlewareAuth usam um socket Unix por requisição e um pipe separado para o token. O teste de sessão reabre o estado após a perda da resposta e exige zero novos processos de MiddlewareAuth durante o replay do comando confirmado. O campo `middleware_transport=managed_unix` exige também o teste de recusa de destino externo, redirecionamento e detecção de canários divididos na saída. O servidor LM Studio sintético continua em loopback. A [prova de agente das duas plataformas](https://github.com/irinery/pocketkernel/actions/runs/49126196377) usa a mesma revisão.

O agregador da linha de comando também confere o XML exato de cada JUnit do E2. O workflow só grava o gate após validar os dez arquivos de resultados, o trace, o dump e os logs. Quando todos os nomes de artefatos pertencem à lista de nomes públicos, o resumo preserva também os caminhos relativos para reconstituir o JSON original e comparar seu SHA-256. Se surgir outro nome, o resumo omite os caminhos.
