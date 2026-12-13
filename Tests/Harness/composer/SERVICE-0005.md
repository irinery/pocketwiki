# Composer 0005/01 — handoff preliminar

Base PocketWiki `d98f09bc4ae667c96c093c9f0b09134326ebb435`; PocketKernel `582e216c13feb7485fa9620d9543b272ec3794b5`; MiddlewareAuth `04f44f62126c785f7b28718d2eff837c28cb65df`. RFC 0005 e cabeçalho R1–R7 versão 0.2.0. Esta entrega é parcial e não aprova gate.

## Reprodução

Na raiz da worktree, com Node e compilador C instalados:

```sh
node --test Tests/Harness/composer/composer.test.mjs
swiftc -typecheck Sources/PocketWikiMac/Services/Harness/Composer/ComposerDraftStore.swift
swiftc Sources/PocketWikiMac/Services/Harness/Composer/ComposerDraftStore.swift Tests/Harness/composer/swift-store-test.swift -o /tmp/pocketwiki-composer-swift-test
/tmp/pocketwiki-composer-swift-test
rm /tmp/pocketwiki-composer-swift-test
swiftc Sources/PocketWikiMac/Services/Harness/Composer/ComposerDraftStore.swift Tests/Harness/composer/swift-corpus-test.swift -o /tmp/pocketwiki-composer-corpus-test
/tmp/pocketwiki-composer-corpus-test
rm /tmp/pocketwiki-composer-corpus-test
```

A suíte Node usa o serviço e stash reais em diretórios temporários privados, removidos ao término. A saída do runner contém nomes dos testes e contagens, sem conteúdo dos anexos ou credenciais. Em 2026-11-14: 45 testes passaram, nenhum skip; typecheck Swift sem saída, exit 0. O teste de store Swift compila e executa `swift-store-test.swift`, com um caso aprovado; corpus compartilhado de referências e drafts executado em JS/Swift: 13 casos aprovados por ambos. Testes adicionais executados isoladamente cobrem HTTP privado, principal válido divergente, NUL em path, callback sem verificador e receipt/hash/estado divergentes. O verificador usado nesses testes substitui a fronteira de processo Kernel; não comprova integração com ledger real. Esses resultados não são uma execução do gate cumulativo nem provam os itens abaixo.

## Portas para integração

`ComposerService({dataDir, rootHandleFor, sourceResolver, secureReaderPath})` recebe diretório privado e policy de roots definida pelo host. Cada grant é `{path,fd}` com descritor de diretório previamente aberto e mantido pelo host; o caminho seleciona somente grant exato e o FD é a autoridade. `ComposerPolicy` vincula também device/inode e rejeita FD fechado ou reutilizado. Após restart o host reabre e concede novamente os FDs autorizados antes de resolver referências persistidas. `sourceResolver(reference, auth)` é a porta confiável para fontes não locais, inclusive quote: deve verificar autorização e proveniência e devolver `{bytes, mime, relative_path?}`. Fontes locais armazenam o root em stash privado, nunca no manifesto público.

`createComposerWikiSource({snapshotFor})` oferece uma porta específica para páginas já carregadas pelo host. `snapshotFor(auth)` deve devolver a fonte ativa compatível com `PocketWikiServedSource`, com `loaded_in_memory: true`, `available` e `files[{path,content}]`; o callback só deve marcar esse booleano quando lê o cache em memória da fonte já selecionada. A porta não abre paths; preview, quote e prepare conferem bytes/hash contra esse snapshot, com UTF-8 e tamanho de MIME limitados. O host precisa injetar a porta ao criar `ComposerService`. A inicialização atual da lane ainda não a conecta ao `WikiAppStore`/`PocketWikiHTTPServer`; fazer isso exige que o integrador forneça esse callback autorizado no limite entre host e serviço. Sem porta, a leitura local continua falhando fechada.

No host Swift, `WikiAppStore.composerWikiSourceSnapshot(for:authorize:)` cria esse payload apenas com `currentFiles` em memória; cache vazio ou autorização negada retorna `nil`. Não chama `servedSourceSnapshot` nem `WikiFolderLoader`, então não reabre o root. `ComposerWikiSourceSnapshot.serializedPayload(for:)` vincula a mesma identidade e valida paths/MIME/tamanho. Não há endpoint ou credencial novos. O app/rig ainda não inicia o Composer JS nem transfere esse payload à instância; a ponte produtiva Swift → Node segue dependência do integrador.

No macOS, execute `node --test Tests/Harness/composer/wiki-host-process.test.mjs`. O teste serializa a fixture com Swift, envia o snapshot por stdin privado ao processo Node filho `wiki-host-worker.mjs` e executa `prepare`/`resolve` no HTTP loopback real do Composer. Execute os casos Node portáteis com `node --test Tests/Harness/composer/wiki-snapshot-source.test.mjs`. Esse primeiro teste de processo usa uma fixture local para `verifyAccepted`; não prova ledger.

Para a prova de receipt em processo separado, compile o worker de teste do PocketKernel no SHA `f307b6d7116e18f47b60310013ab8d39f33e7b9a` e execute `POCKETWIKI_RECEIPT_HOST=/caminho/absoluto/composer-receipt-host node --test Tests/Harness/composer/wiki-ledger-process.test.mjs`. O pai do teste envia `accept` ao worker Go e só aceita do processo Composer uma consulta `verify` com identidade e command_id exatos; reconstrói a chamada ao worker, sem encaminhar frames. O HTTP do Composer rejeita um envelope adulterado, resolve a citação e prova contexto de 1024 bytes no limite e 1025 acima dele; o draft do caso acima do orçamento é reaberto e comparado. O hash de manifesto é verificado por canonicalizador independente. O worker usa a fixture SQL v2 e funções reais do pacote ledger no SHA citado; continua sendo worker de teste, não o processo Kernel de produção, o transporte E1 ou aceite completo de #40. Nenhum endpoint ou credencial é adicionado ao app.

Fontes de suporte: [Apple XNU flags](https://github.com/apple-oss-distributions/xnu/blob/xnu-11417.101.15/bsd/sys/fcntl.h), [XNU macOS 14 sem a flag](https://github.com/apple-oss-distributions/xnu/blob/xnu-10002.81.5/bsd/sys/fcntl.h), `man 2 open` e [openat2 Linux](https://man7.org/linux/man-pages/man2/openat2.2.html).

O helper `src/harness/composer/secure-read.c` precisa ser compilado e instalado em caminho absoluto confiável, passado como `secureReaderPath`; sem ele, a leitura de arquivos falha fechada. A suíte compila o helper em diretório temporário e o remove no término.

O módulo `gateway.mjs` contém `ComposerGateway` e `ComposerPolicy`: o teste usa `LocalCredentialHost` real, verifica audience/scope/thread e consulta concessão explícita. O host deve manter as concessões atualizadas; objetos `auth` e `delegated_identity` não são credenciais e não podem ser aceitos do payload HTTP. Rotas devem usar schema fechado e conectar mutações ao ledger/CAS/receipt E1, sem logar segmentos. Resolve precisa receber identidade delegada verificada para a audience `pocketwiki.context.v1`. É necessário fornecer `rootHandleFor` e `sourceResolver` também na recriação do serviço e manter os FDs válidos durante cada operação. Integração de rotas, registry e shell pertence ao integrador.

## Pendências antes de liberar a lane

- O gateway autentica credenciais do `LocalCredentialHost` E1 e testa policy real. Falta implementar `verifyAccepted` sobre ledger/outbox Kernel real e conectar CAS de agregado E1; não expor `ComposerService` diretamente a payload HTTP.
- 01-01 usa trecho real de arquivo wiki autorizado, preservado por hash e relido após restart; referências a mensagens de thread dependem de `threads.history` E3. 01-05 agora usa `ComposerProjection` e eventos/snapshot verificados no schema real; falta exercício pelo transporte e cliente de E4. Processos independentes, SIGKILL e HTTP privado de pin/resolve foram exercitados; falta rede integrada ao Kernel.
- A leitura usa root concedido por FD e uma única resolução beneath do kernel: macOS `openat(O_RESOLVE_BENEATH|O_NOFOLLOW_ANY|O_UNIQUE)`; Linux `openat2(RESOLVE_BENEATH|RESOLVE_NO_SYMLINKS|RESOLVE_NO_MAGICLINKS)` com verificação de hardlinks. O helper testa suporte no runtime e falha fechado sem fallback. **macOS 14, alvo declarado do produto, não oferece as flags necessárias: leitura de wiki/arquivos retorna ERR_UNAVAILABLE nessa plataforma.** Não há paridade até existir isolamento seguro comprovado ou mudança de alvo. No macOS 26.6.2 passaram testes de troca de symlink e reparent para fora com inode externo de link único, além de substituição de path e FD reutilizado. Ensaio nativo adicional passou isoladamente com 100 mil lookups e leitura legítima confirmada, enquanto outro processo move o diretório e instala inode externo de link único. O teste concorrente não prova formalmente atomicidade contra todo interleaving de rename no XNU; revisão independente permanece obrigatória. Linux e macOS 14 não foram testados nesta máquina.
- O writer JSON serializa processos por lock e sincroniza os bytes antes de renomear. O lock usa arquivo com metadata instalado por hardlink atômico; outro processo recupera lock do mesmo host somente quando o PID deixou de existir. Dono ambíguo, host diferente ou reaper abandonado falham fechados e exigem recuperação operacional; o arquivo e diretório são sincronizados após escrita/rename; SIGKILL após commit confirma replay local; falta injeção de falha nos demais pontos de commit. Eventos são mantidos por 10 minutos ou enquanto necessários para snapshot ativo; tombstones ainda não têm retenção limitada. O store Swift tem teste de falha de escrita seguida de retry e reabertura; falta prova concorrente e de crash.
- O contrato técnico revisável está em `01_composer_dominio.md` nesta lane, para o integrador mover; corpus completo de todas as entidades/comandos em JS/Swift, deadlines, dados sensíveis e evidência dos cenários pelo host real permanecem pendentes. Em especial, `verifyAccepted` e `sourceResolver` ainda podem aguardar indefinidamente: falta deadline/cancelamento e teste correspondente antes de liberar a lane. Não há prova dos gates R1–R7 completos ou CONTEXT-CHAIN.

## Porta proposta para o ledger Kernel

`startComposerHTTP({gateway})` fornece endpoint privado somente em loopback para `POST /v1/composer/pin` e `/v1/composer/resolve` com JSON fechado `{thread_id,input}`, e `/v1/composer/execute` com `{thread_id,command}`; bearer delegado obrigatório, corpo de até 1 MiB e respostas no-store. Não logar bearer ou contexto; TLS/autenticação remota pertencem a E3. O host configura a URL a partir da porta local retornada; nunca aceitar URL da mensagem.

`ComposerGateway.executeAccepted({ bearer, thread_id, command })` é um handler interno para uma intenção já aceita pelo Kernel; não é rota pública nem faz CAS de agregado. Exige `verifyAccepted`, porta confiável que recebe apenas `{principal_id,environment_id,thread_id,command_id}` e devolve `{receipt_id,command_id,principal_id,environment_id,thread_id,operation,command_sha256,state}` autoritativos. O gateway compara identidade, operação, estado accepted/pending e SHA-256 de JCS RFC 8785 do envelope inteiro; se ausente falha com ERR_UNAVAILABLE, divergência retorna ERR_FORBIDDEN. O verificador não pode ecoar dados do cliente como prova e deve autenticar origem do Kernel e obter registro já aceito no ledger/outbox. O bearer deve ser delegado à audience `pocketwiki.context.v1`, com `context.read` e thread vinculado; o gateway autentica com o host E1 e aplica `ComposerPolicy` antes de acessar o store. `command` é o envelope fechado `{protocol_major:1,command_id,environment_id,expected_revision,operation,input}`. O handler aceita somente `composer.prepare`, operação `mutation` no registry. `composer.stage`, `composer.draft.save`, `composer.pin` e `composer.resolve` são portas `local` autenticadas por `ComposerGateway.callLocal`, sem ampliar o enum de commands. Resultado interno é `{result,duplicate}`; Kernel transforma isso no resultado tipado da operação e mantém receipt como autoridade.

Kernel deve, em uma transação própria, validar owner/scope/thread e CAS de `expected_revision`, gravar intenção com hash, receipt e outbox antes do I/O; mesmo command_id/hash devolve o receipt original, divergência retorna conflito. Worker entrega a mesma intenção e credencial delegada à porta. O composer serializa processos e grava efeito, hash da intenção e resultado na mesma substituição de arquivo; replay do mesmo owner/command_id/hash retorna resultado anterior, e payload divergente retorna `ERR_CONFLICT`. Depois da confirmação do composer, Kernel conclui receipt e publica a projeção/evento conforme sua transação. Se a resposta se perder, manter receipt pendente/uncertain e repetir somente a mesma intenção idempotente; nunca gerar novo command_id ou inferir sucesso por timeout. O `command_id` dentro de `composer.pin.input` identifica a intenção consumidora; pin é porta local idempotente.

Teste integrado exigido: subir Kernel E1 e host Composer reais com stores separados; registrar thread e credencial; enviar mutação por `/v1/harness/commands`; matar a ponte após persistência do composer e antes do ack; reiniciar, consultar receipt, reenviar a mesma intenção pelo outbox e confirmar um único efeito/revision e resultado idêntico. Repetir com hash alterado, `expected_revision` obsoleto e principal diferente, verificando ausência de efeito. Validar também snapshot/stream reais com boundary e duplicatas. Os testes locais de dois processos e replay após restart exercitam somente a metade Composer, não substituem esse teste.

A base E1 anuncia apenas `runtime.dispatch`, `runtime.receipt` e `runtime.events`; não há porta de registro de handler Composer. O registry classifica as complementares como `local`, deliberadamente fora do enum de `HarnessCommand`; o dispatcher rejeita essas operações e suas portas locais validam os schemas próprios. Não ampliar o wire por essa diferença.

## Commits da lane

A lista abaixo cobre a base até o checkpoint anterior ao commit deste handoff; o commit do próprio handoff é o HEAD da branch `codex/nh-e2-composer-final`. Nenhum foi enviado ou integrado.

Atualização da integração: a leitura de arquivos foi desabilitada preventivamente. Uma corrida de hardlink entre a abertura e a consulta de `nlink` permite obter bytes fora do grant; a revisão da implementação XNU também não comprovou que `O_UNIQUE` feche a janela em todos os filesystems. `read-disabled.test.mjs` verifica a recusa; os testes anteriores de leitura bem-sucedida não demonstram mais uma capability disponível. SERVICE-0005 e E2 permanecem pendentes até haver contenção comprovada e regressão completa.

- `49a1978` WIP: add isolated composer domain and regression cases
- `daa86bb` Honor composer image boundary in R2
- `80e661a` Reject duplicate references and unknown staging fields
- `99f0e0c` Validate staged attachment thread identity
- `3271b47` Exercise multibyte context budget boundary
- `2b8f9da` Anchor file reads and serialize composer store processes
- `5f1ab0b` Authenticate composer through E1 host and explicit policy
- `7e1dc5b` Add schema-checked composer projection and contract handoff
- `9fbf20d` Retain projection events through snapshot lifetime
- `4e6225a` Recover dead writer locks and prepare real wiki quotes
- `7ec54c5` Add idempotent composer handler for kernel outbox
- `95e0045` Enforce local composer operation classes and atomic Swift save
- `5e5334f` Validate unicode bounds and deduplicate projection event IDs
- `b6c3f03` Test composer write failure and crash replay
- `b7a80c4` Authorize picker previews through local E1 policy
- `17ce138` Align composer reference validation across JS and Swift
- `d32e280` Align draft contracts and expire quote stash
- `873c4da` Expose authenticated loopback context endpoint
- `f42f392` Exercise context pin TTL through delegated HTTP
- `441780f` Bind root grants to descriptors and use kernel beneath resolution
- `fff2e85` Stress kernel beneath lookup during directory reparent
- `12e1726` Guard optional Linux openat2 test headers
- `60b6a5d` Require verified kernel receipt for composer callback
