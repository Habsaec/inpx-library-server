/* Child-process fixture: behaves like a non-leader cluster worker asking the leader to rematch. */
const { scheduleCollectionsMatch } = await import('../../src/collections.js');
scheduleCollectionsMatch({ immediate: true });
setTimeout(() => process.exit(0), 400);
