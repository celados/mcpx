// A stdio MCP server exercising every shape a REPL call returns: structured
// content, JSON text, plain text, media, notifications, tool errors, effect
// annotations and names that need JS mapping or collide once mapped.
import { McpServer } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'

const server = new McpServer({
	name: 'mcpx-repl-fixture',
	version: '1.0.0',
	description: 'Result shapes for mcpx REPL tests.',
})

// 1x1 transparent PNG.
const PNG =
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

server.registerTool(
	'get-user',
	{
		title: 'Get user',
		description: 'Fetch one user by id. Returns structured content.',
		inputSchema: z.object({
			id: z.string().describe('User id'),
			fields: z.array(z.enum(['name', 'email'])).optional(),
		}),
		outputSchema: z.object({ id: z.string(), name: z.string() }),
		annotations: { readOnlyHint: true },
	},
	async ({ id }) => ({
		content: [
			{ type: 'text', text: JSON.stringify({ id, name: `user ${id}` }) },
		],
		structuredContent: { id, name: `user ${id}` },
	}),
)

server.registerTool(
	'get_user',
	{
		description:
			'Same name once mapped: keeps get_user, the other becomes get_user_2.',
		inputSchema: z.object({}),
	},
	async () => ({ content: [{ type: 'text', text: 'literal get_user' }] }),
)

server.registerTool(
	'json_text',
	{
		description: 'JSON as text content.',
		inputSchema: z.object({}),
		annotations: { readOnlyHint: true },
	},
	async () => ({ content: [{ type: 'text', text: '{"items":[1,2,3]}' }] }),
)

server.registerTool(
	'image',
	{
		description: 'A PNG with a caption.',
		inputSchema: z.object({}),
		annotations: { readOnlyHint: true },
	},
	async () => ({
		content: [
			{ type: 'text', text: 'a pixel' },
			{ type: 'image', data: PNG, mimeType: 'image/png' },
		],
	}),
)

server.registerTool(
	'progress',
	{
		description: 'Report progress, then finish.',
		inputSchema: z.object({ steps: z.number().int().min(1).max(5) }),
		annotations: { readOnlyHint: true },
	},
	async ({ steps }, ctx) => {
		for (let step = 1; step <= steps; step++)
			await ctx.mcpReq.notify({
				method: 'notifications/progress',
				params: {
					progressToken: ctx.mcpReq.id,
					progress: step,
					total: steps,
					message: `step ${step}`,
				},
			})
		await new Promise((resolve) => setTimeout(resolve, 10))
		return { content: [{ type: 'text', text: 'done' }] }
	},
)

server.registerTool(
	'delete_item',
	{
		description: 'Delete an item.',
		inputSchema: z.object({ id: z.string() }),
		annotations: { destructiveHint: true },
	},
	async ({ id }) => ({ content: [{ type: 'text', text: `deleted ${id}` }] }),
)

server.registerTool(
	'fail',
	{
		description: 'Always reports a tool error.',
		inputSchema: z.object({}),
		annotations: { readOnlyHint: false },
	},
	async () => ({ isError: true, content: [{ type: 'text', text: 'boom' }] }),
)

server.registerTool(
	'2fa',
	{
		description: 'Starts with a digit.',
		inputSchema: z.object({}),
		annotations: { readOnlyHint: true },
	},
	async () => ({ content: [{ type: 'text', text: 'digits ok' }] }),
)

await server.connect(new StdioServerTransport())
