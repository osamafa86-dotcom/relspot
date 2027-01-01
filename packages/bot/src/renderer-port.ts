// The port lives with the renderer, where both of its forms are: inside this process, and
// as a service of its own. The bot's modules keep importing it from here.
export {
  createLocalRenderer,
  type Inspection,
  type KitFile,
  type KitReading,
  type RendererPort,
  type RendererService,
  type RenderOptions,
  type TemplateInfo,
  type TemplateProblem,
} from "@relspot/renderer";
