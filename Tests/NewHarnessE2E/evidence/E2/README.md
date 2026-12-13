# Retomada do E2

A [execução 49130340004](https://github.com/irinery/pocketwiki/actions/runs/49130340004) passou nos 12 pares do E2 em macOS 26 e na regressão Linux. Os dez JUnit têm zero falhas e zero skips. O [registro na #40](https://github.com/irinery/pocketwiki/issues/40#issuecomment-7675963453) reúne a revisão e os digests de cada serviço.

## Base testada

| Repositório | Commit |
| --- | --- |
| PocketWiki | `b342c57b8a9eace88fc667d86217ed41644057c5` |
| PocketKernel | `4f9988398bc26c11751f40cac642b1919595af6e` |
| MiddlewareAuth | `6cdd7a0d4196200e5f9b4f96c8c75f0212ceaab3` |

Essas revisões foram publicadas em `codex/nh-e2-integration`. Para reproduzir a base, use os três SHAs acima em checkouts limpos. Este commit de documentação guarda a prova da revisão anterior. O [PR do Wiki](https://github.com/irinery/pocketwiki/pull/62) e o [PR do Kernel](https://github.com/irinery/pocketkernel/pull/16) ficaram em rascunho, sem merge na main.

## O que foi preservado

O [gate.json](gate.json) foi reconstituído a partir da revisão sanitizada do runner. O SHA-256 do arquivo coincide com o digest emitido pelo agregador. A partir da raiz do Wiki, confira com o comando abaixo.

```sh
printf '%s  %s\n' 655fe63ba7d5fe8c402db86dd65232306c0468824ddf36e94977ce2b23b74081 Tests/NewHarnessE2E/evidence/E2/gate.json | shasum -a 256 -c -
```

Os dez XML ocupam os caminhos relativos indicados em `artifact_paths`. Os demais caminhos apontam para arquivos privados do host efêmero. Uma nova verificação cumulativa exige gerar novamente esses arquivos na [execução conjunta](../../../../docs/rfcs/new-harness/e2-validacao-local.md#auditoria-conjunta-dos-arquivos-do-e2).

## Decisões para a próxima etapa

O protocolo de diagnóstico 1.0 omite logs e devolve `truncated=true` quando solicitados. A extensão 1.1 ficou para depois. A retomada de memória exige o mesmo comando, associação, geração, permissões vigentes, arquivos íntegros e escritor exclusivo. A exportação de memória permanece restrita ao teste com aprovação separada dos bytes sanitizados e sem notas pessoais.

Aguardar o aceite do [gate E2](https://github.com/irinery/pocketwiki/issues/40) antes de iniciar o [E3](https://github.com/irinery/pocketwiki/issues/41). O E3 prevê 18 pares cumulativos e quatro frentes de domínio, incluindo threads, checkpoints, terminal e ambientes.
