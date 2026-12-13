# Contexto do Composer

O Composer prepara o material que acompanha uma mensagem na aba de IA. O host define as fontes disponíveis para a identidade e a conversa atuais.

## Termos

**Cópia imutável** é o conjunto de bytes capturado e aceito na prévia. Alterações posteriores do arquivo de origem preservam essa cópia.

**Fonte viva** é um anexo que exige nova verificação do objeto e da raiz na preparação. Se o objeto ou o conteúdo divergir da prévia, a preparação falha e o rascunho é preservado.
_Evite_ usar “arquivo selecionado” para indicar a garantia de identidade do objeto.

**Concessão de objeto** é a autorização privada do host para ler um arquivo já aberto, vinculada à identidade, ao ambiente e à conversa. O nome exibido serve para apresentação.

**Contexto preparado** é o conjunto de segmentos congelados, com manifesto e hash, que o comando pode resolver sob identidade delegada.

**Pin de contexto** é a retenção de um contexto preparado por um comando específico além do prazo normal. A leitura continua sujeita à autorização.
_Evite_ confundir com o pin de versão de um repositório usado pelo executor.
