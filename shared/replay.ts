/** The offline catalog is intentionally finite. Only explicit sample requests run archived code. */
export const examples = [
  {
    id: 'split1',
    title: 'AA 分账器',
    goal: '做一个 AA 分账器，输入总金额和人数，显示每人应付多少。金额保留两位小数，人数不能为零。',
  },
  { id: 'todo1', title: '待办清单', goal: '做一个待办清单，可以添加、勾选和删除事项，在本机保存。' },
  { id: 'todo3', title: '表单待办', goal: '做一个表单待办，按回车添加事项，重新打开时保留记录。' },
  { id: 'quiz1', title: '三题测验', goal: '做一个三题加法测验，可以交卷计分和重置。' },
] as const
export const exampleFor = (goal: string) =>
  examples.find((x) => [x.goal, x.title, x.title.replace(' ', '')].includes(goal.trim()))
