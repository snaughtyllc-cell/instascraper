// One-off local cache repair: node scripts/backfill-playable-videos.js
const { backfillPlayableVideos } = require('../video-backfill');

async function main() {
  let result;
  do {
    result = await backfillPlayableVideos({ limit: 25 });
  } while (result.remaining > 0 && result.checked > 0);
}

if (require.main === module) {
  main().catch(error => {
    console.error('[video-compat] backfill failed:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { main };
