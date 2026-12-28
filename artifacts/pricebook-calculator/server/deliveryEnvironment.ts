/**
 * Decides whether this process may ever hand a message to the mail provider. Fails closed: only an exact,
 * non-deployed development or test environment is eligible. Webhook, reporting and public inquiry
 * environment resolution are separate and unaffected.
 */
export type DeliveryEnvironment = "development" | "test" | "production" | "unresolved";

/** Unset, "", "0" and "false" are the only values that mean "not a deployment". Replit sets "1". */
export function isDeployedRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.REPLIT_DEPLOYMENT;
  return !(value === undefined || value === "" || value === "0" || value === "false");
}

export function resolveDeliveryEnvironment(env: NodeJS.ProcessEnv = process.env): DeliveryEnvironment {
  if (isDeployedRuntime(env) || env.NODE_ENV === "production") return "production";
  if (env.NODE_ENV === "development" || env.NODE_ENV === "test") return env.NODE_ENV;
  return "unresolved";
}

export function isDeliveryEligible(env: NodeJS.ProcessEnv = process.env): boolean {
  const resolved = resolveDeliveryEnvironment(env);
  return resolved === "development" || resolved === "test";
}
