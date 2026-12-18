// Pi receives a closed object for every tool. Optional behavior is expressed
// by values in the schema, never by silently dropping an argument.
export function defineTool<Name extends string, Property>(
  name: Name, description: string, properties: Record<string, Property>,
) {
  return {
    type: 'function' as const,
    name,
    description,
    strict: true,
    parameters: {
      type: 'object' as const,
      properties,
      required: Object.keys(properties),
      additionalProperties: false,
    },
  };
}
