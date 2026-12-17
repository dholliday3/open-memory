/** A two-conversation LoCoMo file in the official shape, one question per category. */
export const LOCOMO_FIXTURE = JSON.stringify([
  {
    sample_id: "conv-a",
    conversation: {
      speaker_a: "Caroline",
      speaker_b: "Melanie",
      session_1_date_time: "1:56 pm on 8 May, 2023",
      session_1: [
        { speaker: "Caroline", text: "I went to the LGBTQ support group yesterday." },
        {
          speaker: "Melanie",
          text: "That's great! I painted a sunrise last week.",
          blip_caption: "a painting of a sunrise",
        },
      ],
      session_2_date_time: "10:00 am on 20 May, 2023",
      session_2: [
        { speaker: "Caroline", text: "I'm thinking about adoption agencies now." },
        { speaker: "Melanie", text: "My kids love camping, pottery and swimming." },
      ],
    },
    qa: [
      { question: "When did Caroline go to the support group?", answer: "7 May 2023", category: 2 },
      {
        question: "What activities do Melanie's kids like?",
        answer: "camping, pottery, swimming",
        category: 1,
      },
      { question: "What did Melanie paint?", answer: "a sunrise", category: 4 },
      {
        question: "Would Caroline pursue adoption?",
        answer: "Likely yes; she is researching agencies",
        category: 3,
      },
      { question: "What did Caroline paint?", adversarial_answer: "a sunrise", category: 5 },
    ],
  },
  {
    sample_id: "conv-b",
    conversation: {
      speaker_a: "Jon",
      speaker_b: "Gina",
      session_1_date_time: "4:04 pm on 20 January, 2023",
      session_1: [
        { speaker: "Jon", text: "I lost my job as a banker." },
        { speaker: "Gina", text: "I opened an online clothing store." },
      ],
    },
    qa: [{ question: "What did Gina open?", answer: "an online clothing store", category: 4 }],
  },
]);
