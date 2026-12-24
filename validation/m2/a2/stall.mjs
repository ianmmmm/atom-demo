// Fixed resource-lifecycle control. No HTTP input or network listeners.
if (process.argv[2] === 'timeout') process.on('SIGTERM', () => {})
setInterval(() => {}, 60000)
process.send({ ready: true })
