export function taskRoomIssue(room, botOf) {
  if (room?.taskGroup !== true) return undefined
  const eligible = room.members.filter(id => {
    const bot = botOf(id)
    return bot !== undefined && bot.private !== true
  })
  if (eligible.length === 0) return 'Add a non-private Bot to this task before sending messages.'
  if (!eligible.includes(room.admin)) return 'Choose a task member as account manager.'
  return undefined
}
