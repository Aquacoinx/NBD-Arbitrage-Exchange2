declare module "jsr:@supabase/functions-js/edge-runtime.d.ts" {}
declare namespace Deno {
  namespace env { function get(name: string): string | undefined; }
  function serve(handler: (req: Request) => Response | Promise<Response>): void;
}
