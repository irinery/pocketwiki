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
