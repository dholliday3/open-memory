import { type AuthFn, localDev } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";
import { people } from "#lib/team.js";

/**
 * Demo sign-in for local runs only: the `x-demo-user` header picks a person from `people`. It works
 * only where eve's own `localDev()` would accept the request (an `eve dev` or `eve eval` server, from
 * this machine), so a deployment ignores it. Replace it with your app's auth.
 */
function demoUser(): AuthFn<Request> {
  const local = localDev();
  return async (request) => {
    if (!(await local(request))) return null;
    const id = request.headers.get("x-demo-user");
    const person = id && id in people ? people[id as keyof typeof people] : undefined;
    if (!id || !person) return null;
    return {
      authenticator: "demo",
      principalId: id,
      principalType: "user",
      attributes: { user_id: id, email: person.email },
    };
  };
}

export default eveChannel({ auth: [demoUser(), localDev()] });
