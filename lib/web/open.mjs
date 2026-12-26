// The dashboard of a VM that runs without --web, for tinydock ui: starts when
// somebody asks for it. make() resolves to what startWeb() returns.
export function dashboard(make) {
  let web;
  const open = async () => {
    try { return { url: (await (web ??= make())).url }; }
    catch (error) {
      web = undefined;
      if (error.code === "MODULE_NOT_FOUND" || error.code === "ERR_MODULE_NOT_FOUND") throw new Error("the dashboard is not installed. Install tinydock with npm install --include=optional");
      throw error;
    }
  };
  return { open, close: () => web?.then(web => web.close(), () => {}) };
}
