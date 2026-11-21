// Vercel serverless function: every request is rewritten here (see vercel.json)
// and handled by the compiled Nest app. `npm run vercel-build` produces ../dist.
module.exports = require('../dist/serverless').default;
