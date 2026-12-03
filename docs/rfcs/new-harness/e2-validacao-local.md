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
