// Answers are stored as option indices. The branch key keeps the four
// follow-up questions separate when aggregating answers.
export const PRICE = 25;
export const LABELS = ['Sleep challenge', 'Follow-up', 'Frequency', 'Tried before', 'Barrier', 'Purchase timing'];

const first = {
  key: 'challenge',
  title: 'What’s getting in the way of your sleep?',
  options: ['I wake up too hot', 'I wake up during the night', 'I struggle to fall asleep', 'I wake up tired'],
};
const followUps = [
  {
    key: 'heat_time',
    title: 'When do you tend to wake up hot?',
    options: ['In the first few hours', 'In the middle of the night', 'Close to morning', 'It varies'],
  },
  {
    key: 'wake_trigger',
    title: 'What do you notice when you wake up?',
    options: ['I feel too warm', 'I hear noise', 'My mind starts racing', 'I’m not sure'],
  },
  {
    key: 'bedtime',
    title: 'What keeps you awake at bedtime?',
    options: ['I feel too warm', 'My mind is busy', 'I don’t feel sleepy', 'It varies'],
  },
  {
    key: 'morning',
    title: 'How long does that tired feeling last?',
    options: ['A few minutes', 'A few hours', 'Most of the day', 'It varies'],
  },
];
const shared = [
  {
    key: 'frequency',
    title: 'How often does this happen?',
    options: ['Less than once a week', '1–2 nights a week', '3–4 nights a week', '5–7 nights a week'],
  },
  {
    key: 'tried',
    title: 'What have you tried most recently?',
    options: ['Changing my bedding or room', 'Adjusting my bedtime routine', 'Using a sleep tracker', 'Nothing yet'],
  },
  {
    key: 'barrier',
    title: 'What might hold you back from a $' + PRICE + ' at-home sleep test?',
    options: ['The price', 'I’m unsure what I’d learn', 'Wearing a patch overnight', 'Nothing right now'],
  },
  {
    key: 'timing',
    title: 'When would you consider buying a test?',
    options: ['Today', 'Later this week', 'I’m comparing options', 'I’m just researching'],
  },
];

export function question(i, answers = []) {
  if (!Number.isInteger(i) || i < 0 || i >= LABELS.length) throw new RangeError('Unknown quiz step');
  if (i === 0) return first;
  if (i === 1) return followUps[answers[0]] ?? followUps[0];
  return shared[i - 2];
}

// This is the personalized policy only. The comparison group receives
// an independent random draw from the same three amounts on the server.
export function discount(answers) {
  if (answers[4] === 0) return 6;
  return answers[5] === 2 || answers[5] === 3 ? 4 : 2;
}

// The two commercial answers do not change the content of the sleep result.
const themes = [
  [
    ['Warmth early in the night',
      'Try a lighter top layer tonight. In the morning, note whether you still felt hot in the first few hours.',
      'What did my temperature do right after bedtime?'],
    ['Midnight wake-ups',
      'Leave a lighter blanket within reach. If you switch covers, jot down roughly when it happened in the morning.',
      'Did my temperature change around the time I woke up hot?'],
    ['Heat toward morning',
      'Check when your heating comes on and compare it with the time you tend to wake up hot.',
      'What happened to my temperature in the hour before I woke?'],
    ['Warmth at different hours',
      'For three mornings, note when you felt warm. See whether it was early, midway through the night or close to waking.',
      'Where did shifts in temperature and sleep interruptions overlap?'],
  ],
  [
    ['Warm, interrupted nights',
      'Use a cover you can remove easily. In the morning, note whether you noticed the warmth before or after waking.',
      'Was my temperature already rising when I woke?'],
    ['Sounds around wake-ups',
      'Write down the sounds you remember in the morning. A rough time for each sound can help you spot a recurring pattern.',
      'Was my temperature steady when I remember hearing noise?'],
    ['An active mind after waking',
      'Leave paper by your bed. If a thought keeps coming back, put it on tomorrow’s list.',
      'Did I have one long interruption or several shorter ones?'],
    ['Wake-ups without a clear trigger',
      'Tomorrow morning, write down the first thing you remember about each wake-up, even if it was just a change in comfort.',
      'Which interruptions, if any, coincided with a temperature change?'],
  ],
  [
    ['Too warm at bedtime',
      'Start with a lighter cover and keep an extra layer nearby. Notice how comfortable you feel as you settle in.',
      'How did my temperature change between lights out and falling asleep?'],
    ['A busy mind at bedtime',
      'Before you get into bed, write down the first few things you want to do tomorrow so you have a place to leave them.',
      'What did my temperature look like while I was still settling in?'],
    ['Wide awake at lights out',
      'Tonight, note when you first feel sleepy and when you turn out the lights. See how far apart those times are.',
      'Where does my first stretch of sleep appear on the timeline?'],
    ['An uneven start to sleep',
      'Log lights out, room comfort and how easy it felt to drift off. Compare two different evenings.',
      'What changed during the first hour of my night?'],
  ],
  [
    ['A slow start in the morning',
      'Rate your energy when you wake up and again after breakfast. Note how quickly the feeling wears off.',
      'Were there interruptions in my last hour of sleep?'],
    ['Tired through the morning',
      'Write down how rested you feel at breakfast and at lunch, along with any wake-ups you remember.',
      'When was my longest stretch of uninterrupted sleep?'],
    ['Tired well into the day',
      'Note when your energy is lowest and how long you slept. If tiredness keeps affecting daily life, talk with a clinician.',
      'What can we learn from a single night, and what questions are still open?'],
    ['Mornings that feel different',
      'Compare two mornings. Note how rested you feel, when you woke up and how comfortable you felt overnight.',
      'What should I compare with a night when I woke up feeling more rested?'],
  ],
];

const testFocus = [
  'Orion’s patch can show how your temperature changed around the time you felt hot.',
  'Orion’s patch lets you compare temperature shifts with interruptions in your sleep.',
  'Orion’s patch can show your temperature pattern as you settle into sleep.',
  'Orion’s patch can show temperature changes and interruptions before you woke.',
];
const context = [
  'Since this happens less than weekly, one night may miss it.',
  'Since this happens once or twice a week, the test night may be different.',
  'At three or four nights a week, it’s worth checking whether the test night felt typical.',
  'Since this happens most nights, compare the report with your usual experience.',
];
const comparison = [
  'Note which bedding you use.',
  'Record your bedtime routine.',
  'Compare the timeline with your tracker.',
  '',
];

export function result(answers) {
  const [challenge, detail, frequency, tried] = answers;
  const theme = themes[challenge]?.[detail];
  if (!theme || !context[frequency] || comparison[tried] === undefined) {
    throw new RangeError('Finish the sleep questions to see your result.');
  }
  const [title, tip, advisor] = theme;
  const summary = [testFocus[challenge], context[frequency], comparison[tried]].filter(Boolean).join(' ');
  return { title, summary, tip, advisor };
}
