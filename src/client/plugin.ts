import type { Client } from './client.ts'

/** Something that can be added to any client, such as a middleware together with its listeners. */
export interface Plugin {
  /** Each client can only have one plugin with the same name. */
  readonly name: string
  /** Called once, when the plugin is installed. The client does not connect until it finishes. */
  setup(client: Client): unknown
}
