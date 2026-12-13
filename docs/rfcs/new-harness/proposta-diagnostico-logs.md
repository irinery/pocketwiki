# RFC 0016 · proposta de logs estruturados

Em revisão na [#85](https://github.com/irinery/pocketwiki/issues/85). Este experimento vive só em testes. O contrato congelado 1.0 continua rejeitando o campo `logs`. O pedido com `include_logs=true` ainda resulta em omissão explícita e `truncated=true`.

## Decisão proposta

Exigir adesão de ambas as pontas por versão, capability e hash do novo schema antes de usar a extensão. O ensaio usa 1.1 apenas para distinguir os bytes. A ausência de negociação preserva o comportamento 1.0. Mesmo com negociação, a inclusão depende de pedido explícito, com padrão desligado.

O host valida a autorização e escolhe um fluxo do ambiente em ordem crescente até a fronteira do snapshot. O ensaio começa depois dessa seleção. Não aceita contexto de run, thread ou principal fornecido no evento. Para cada `ComponentHealth`, guarda apenas `component_id`, `state` e `code` em combinações permitidas para runtime, store, bridge e middlewareauth. Descarta outros tipos e sinaliza truncamento. Uma entrada de saúde inválida, duplicada, fora de ordem ou de outro ambiente invalida a prévia. Nenhuma mensagem livre, caminho, ID de evento, sequência ou horário entra na lista.

O ensaio examina até 200 eventos e contabiliza o JSON compacto completo em UTF-8, inclusive o envelope e os separadores. O orçamento padrão é 262144 bytes, entre 1024 e 1048576. Se a base não couber, a prévia falha. Se faltar espaço para uma entrada inteira, a lista para e sinaliza truncamento. O limite de correlações continua em 100.

Toda alteração de bytes exige nova prévia, novo SHA-256 e aprovação dos bytes exatos. O experimento não grava uma exportação. A negociação, a vinculação a uma execução autorizada, a revisão de privacidade e o consentimento no cliente continuam pendentes antes de qualquer ativação.

## Verificação

`node --test Tests/Harness/diagnostics/structured-log-proposal.test.mjs Tests/NewHarnessE2E/diagnostics-proof.test.mjs`

O probe privado de SERVICE-0016 também projeta em memória o evento confirmado durante a paginação. O ensaio não altera o arquivo aprovado, o receipt, o relatório do probe nem o gate.
