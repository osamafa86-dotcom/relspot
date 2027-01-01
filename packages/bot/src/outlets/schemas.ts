import { z } from "zod";

/** Which outlets a text asks the work to be made for, as a model answers it. */
export const outletsMeantSchema = z.strictObject({
  outlets: z
    .array(z.number())
    .describe("The numbers of the outlets this request is to be made for. Empty when it does not say."),
});
export type OutletsMeant = z.output<typeof outletsMeantSchema>;
