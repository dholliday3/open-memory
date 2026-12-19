import { type AuthFn, localDev, vercelOidc } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";
import { people } from "../lib/people.ts";

/**
 * Only for check.mjs: with OPEN_MEMORY_EXAMPLE_CHECK_TOKEN set, a request bearing it signs in as the person the
 * x-check-user header names. Unset (any real deployment), it admits nobody. Replace it with your app's auth.
 */
function checkUser(): AuthFn<Request> {
  return (request) => {
    const token = process.env.OPEN_MEMORY_EXAMPLE_CHECK_TOKEN;
    if (!token || request.headers.get("authorization") !== `Bearer ${token}`) return null;
    const id = request.headers.get("x-check-user") ?? "";
    const person = Object.hasOwn(people, id) ? people[id as keyof typeof people] : undefined;
    if (!person) return null;
    return {
      authenticator: "check",
      principalId: id,
      principalType: "user",
      attributes: { email: person.email },
    };
  };
}

export default eveChannel({ auth: [checkUser(), vercelOidc(), localDev()] });
