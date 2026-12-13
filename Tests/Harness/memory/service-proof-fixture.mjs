import { fixtureUUID } from '../runtime/fixture-identities.mjs';

export function memoryProofIdentities(seed) {
  const id = label => fixtureUUID(seed, `memory-service-${label}`);
  const principal_id = id('principal');
  const environment_id = id('environment-a');
  const project_id = id('project-a');
  const actor = (environment_id, project_id, thread) => ({
    principal_id, environment_id, project_id, ...(thread ? { thread_id:id(thread) } : {})
  });
  return {
    a:actor(environment_id, project_id, 'thread-a'),
    a2:actor(environment_id, project_id, 'thread-a2'),
    a3:actor(environment_id, project_id, 'thread-a3'),
    a4:actor(environment_id, project_id, 'thread-a4'),
    project:actor(environment_id, project_id),
    b:actor(environment_id, id('project-b'), 'thread-b'),
    otherEnvironment:actor(id('environment-b'), project_id, 'thread-a'),
    linked:actor(environment_id, id('symlink-project'), 'symlink-thread'),
    interrupted:actor(environment_id, id('interrupted-project'), 'interrupted-thread')
  };
}

export function memoryProofNamespace({ environment_id, project_id, thread_id }) {
  return { environment_id, project_id, ...(thread_id ? { thread_id } : {}), schema_version:2, note_revision:0 };
}
