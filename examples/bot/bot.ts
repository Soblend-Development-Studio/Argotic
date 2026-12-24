import { CommandRouter, type Client } from 'argotic'

const MENU = ['Margherita', 'Pepperoni', 'Four cheeses']

/** Everything the bot does. It does not know if the WhatsApp behind it is the real one. */
export function attend(client: Client): void {
  const router = new CommandRouter('!')

  router.command(
    'menu',
    ({ message }) => {
      const lines = MENU.map((pizza, index) => `${index + 1}. ${pizza}`)
      return message.reply(lines.join('\n'))
    },
    { description: 'what we have today' }
  )

  router.command(
    'order',
    async ({ args, message }) => {
      const pizzas = args.flatMap(number => MENU[Number(number) - 1] ?? [])
      if (pizzas.length === 0 || pizzas.length < args.length) {
        await message.reply('Write the numbers of the menu, for example: !order 1 3')
        return
      }
      await message.react('👍')
      await message.reply(`We are on it: ${pizzas.join(', ')}`)
    },
    { description: 'order by number, for example: !order 1 3' }
  )

  router.command('help', ({ message }) => {
    const lines = router.commands.map(({ name, description }) =>
      description ? `!${name}: ${description}` : `!${name}`
    )
    return message.reply(lines.join('\n'))
  })

  client.use(router.middleware)
  client.on('message', async message => {
    if (message.fromMe || message.isGroup) return
    await message.reply('Write !help to see what I can do')
  })
}
