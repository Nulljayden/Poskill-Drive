// DEVELOPMENT ONLY: a fake single-sign-on provider for trying Poskill Drive locally.
// Any username works; the user's email becomes <username>@example.com. Never expose this to a network.
import Provider from "oidc-provider";

const port = Number(process.env.MOCK_IDP_PORT ?? 9000);
const appUrl = process.env.PUBLIC_URL ?? "http://localhost:8080";

const oidc = new Provider(`http://localhost:${port}`, {
  clients: [{
    client_id: "poskill-dev",
    client_secret: "dev-secret-not-for-production",
    redirect_uris: [`${appUrl}/auth/callback`],
    grant_types: ["authorization_code"],
    response_types: ["code"],
  }],
  claims: { openid: ["sub"], email: ["email", "email_verified"], profile: ["name", "preferred_username"], groups: ["groups"] },
  scopes: ["openid", "email", "profile", "groups"],
  features: { devInteractions: { enabled: true } },
  pkce: { required: () => true },
  async findAccount(_ctx, id) {
    return {
      accountId: id,
      async claims() {
        return { sub: id, email: `${id}@example.com`, email_verified: process.env.MOCK_UNVERIFIED_EMAIL !== "true", name: id[0].toUpperCase() + id.slice(1), preferred_username: id, groups: id.startsWith("admin") ? ["drive-admins"] : [] };
      },
    };
  },
  loadExistingGrant: async (ctx) => {
    // Auto-consent for the dev client.
    const grant = new ctx.oidc.provider.Grant({ clientId: ctx.oidc.client.clientId, accountId: ctx.oidc.session.accountId });
    grant.addOIDCScope("openid email profile groups");
    await grant.save();
    return grant;
  },
});
oidc.proxy = false;
oidc.listen(port, () => console.log(`Mock SSO provider on http://localhost:${port} (dev only)`));
