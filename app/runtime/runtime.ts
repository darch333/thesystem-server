// Stands in for Base44's secret store: the same secrets.get(NAME) call, read from the server's private settings.
export const secrets = {
  get(name: string): string | undefined {
    const v = Deno.env.get(name);
    return v === undefined || v === "" ? undefined : v;
  },
};
