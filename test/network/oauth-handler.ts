// The upstream fixture supplies its OAuth scopes with an Express-only
// verifier stub. Mint a real scoped DPoP grant in the Worker database so
// the actual Worker proxy must authorize the request and call the server.
export function proxyHandler(ctx) {
  return async (req, res, next) => {
    try {
      const { credentials } = await ctx.authVerifier.authorization({ authorize() {} })({ req })
      using grant = ctx.oauthFixture.asOAuth(credentials, 'atproto ' + req.get('x-test-scope'))
      const response = await ctx.oauthFixture.fetch(
        new URL(req.originalUrl, ctx.cfg.service.publicUrl),
        {
          method: req.method,
          headers: { ...grant.headers, 'atproto-proxy': req.get('atproto-proxy') },
        },
      )
      res.status(response.status).end(Buffer.from(await response.arrayBuffer()))
    } catch (error) {
      next(error)
    }
  }
}
