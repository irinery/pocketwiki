# RFC 0016 · proposta de logs estruturados

A decisão da [#85](https://github.com/irinery/pocketwiki/issues/85) aceita para o E2 a omissão de logs com `truncated=true` quando `include_logs=true`. O contrato congelado 1.0 continua rejeitando o campo `logs`. A prova privada 01-03 verifica a omissão, o limite e os bytes exatos da prévia aprovada. A regra de `run_id` segue fechada no host privado.

## Proposta futura para 1.1

Exigir adesão de ambas as pontas por versão, capability e hash do novo schema antes de usar a extensão. O ensaio usa 1.1 apenas para distinguir os bytes. A ausência de negociação preserva o comportamento 1.0. Mesmo com negociação, a inclusão depende de pedido explícito, com padrão desligado.

O host valida a autorização e escolhe um fluxo do ambiente em ordem crescente até a fronteira do snapshot. O ensaio começa depois dessa seleção. Não aceita contexto de run, thread ou principal fornecido no evento. Para cada `ComponentHealth`, guarda apenas `component_id`, `state` e `code` em combinações permitidas para runtime, store, bridge e middlewareauth. Descarta outros tipos e sinaliza truncamento. Uma entrada de saúde inválida, duplicada, fora de ordem ou de outro ambiente invalida a prévia. Nenhuma mensagem livre, caminho, ID de evento, sequência ou horário entra na lista.

O ensaio examina até 200 eventos e contabiliza o JSON compacto completo em UTF-8, inclusive o envelope e os separadores. O orçamento padrão é 262144 bytes, entre 1024 e 1048576. Se a base não couber, a prévia falha. Se faltar espaço para uma entrada inteira, a lista para e sinaliza truncamento. O limite de correlações continua em 100.

Toda alteração de bytes exige nova prévia, novo SHA-256 e aprovação dos bytes exatos. O experimento não grava uma exportação. A negociação, a vinculação a uma execução autorizada, a revisão de privacidade e o consentimento no cliente continuam pendentes antes de qualquer ativação.

## Verificação

`node --test Tests/Harness/diagnostics/structured-log-proposal.test.mjs Tests/NewHarnessE2E/diagnostics-proof.test.mjs`

O probe privado de SERVICE-0016 também projeta em memória o evento confirmado durante a paginação. O ensaio 1.1 fica restrito aos testes. O artefato de serviço e o gate do E2 usam a prova 1.0.
