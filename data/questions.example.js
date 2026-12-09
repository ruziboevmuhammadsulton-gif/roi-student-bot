// Example placeholder question bank for local development / offline testing.
// Production questions are stored privately in Supabase (public.roi_chem_questions).
const questionPool = [
  {
    id: 'sample_0001',
    text: 'What is the chemical symbol for Water?',
    options: [
      { label: 'a', text: 'H₂O' },
      { label: 'b', text: 'CO₂' },
      { label: 'c', text: 'O₂' },
      { label: 'd', text: 'NaCl' },
      { label: 'e', text: 'NH₃' }
    ],
    correctOffset: 0
  },
  {
    id: 'sample_0002',
    text: 'What is the atomic number of Carbon?',
    options: [
      { label: 'a', text: '4' },
      { label: 'b', text: '6' },
      { label: 'c', text: '8' },
      { label: 'd', text: '12' },
      { label: 'e', text: '14' }
    ],
    correctOffset: 1
  }
];

if (typeof module !== 'undefined') {
  module.exports = questionPool;
}
