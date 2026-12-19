/**
 * Basic care by plant category (Indian conditions), used by the offline plant
 * scanner after it identifies the plant. Keep each line short; it is shown as
 * "Water: …", "Light: …", "Soil: …", "Feed: …".
 */
module.exports = {
  houseplant: {
    watering: 'When the top 2–3 cm of soil is dry; less in winter. Never let the pot stand in water.',
    sunlight: 'Bright indirect light near a window; no harsh afternoon sun.',
    soil: 'Light, well-draining potting mix (soil + cocopeat + compost) in a pot with drainage holes.',
    fertilizer: 'Liquid or slow-release feed once a month in spring–monsoon; skip in winter.',
  },
  succulent: {
    watering: 'Only when the soil is completely dry, about every 1–2 weeks; very little in monsoon and winter.',
    sunlight: '4–6 hours of bright light; morning sun is ideal.',
    soil: 'Gritty, fast-draining mix (sand or perlite + soil); terracotta pots help.',
    fertilizer: 'Diluted feed once every 1–2 months in the growing season.',
  },
  herb: {
    watering: 'Keep soil lightly moist; water when the top 2 cm is dry.',
    sunlight: '4–6 hours of direct sun; light shade in peak summer afternoons.',
    soil: 'Loose, fertile mix with compost and good drainage.',
    fertilizer: 'Vermicompost or compost every 3–4 weeks; pinch tips to keep it bushy.',
  },
  vegetable: {
    watering: 'Deep watering at the base every 1–2 days in summer, less in winter; avoid wetting leaves.',
    sunlight: '6+ hours of direct sun.',
    soil: 'Rich soil with plenty of compost; mulch to keep moisture.',
    fertilizer: 'Compost or vermicompost every 2–3 weeks; balanced NPK when flowering and fruiting.',
  },
  fruit: {
    watering: 'Deep watering 1–2 times a week (more in summer, in pots more often); let the top soil dry between.',
    sunlight: 'Full sun, 6–8 hours.',
    soil: 'Deep, well-draining soil enriched with compost; large pots (18"+) if grown on a terrace.',
    fertilizer: 'Compost twice a year plus balanced NPK before flowering; extra potash for fruiting.',
  },
  flowering: {
    watering: 'When the top 2 cm of soil is dry; water at the base in the morning.',
    sunlight: '4–6 hours of sun for good blooms.',
    soil: 'Well-draining mix with compost.',
    fertilizer: 'Bloom feed (higher phosphorus and potash) every 2–3 weeks while flowering; remove faded flowers.',
  },
  tree: {
    watering: 'Young plants twice a week; established trees deep watering every 1–2 weeks in dry months.',
    sunlight: 'Full sun.',
    soil: 'Deep, well-drained soil; mulch around the base.',
    fertilizer: 'Compost or farmyard manure at the start of monsoon and after winter.',
  },
  lawn: {
    watering: 'Early morning, deeply 2–3 times a week rather than a little daily.',
    sunlight: 'Full sun for most lawn grasses.',
    soil: 'Level, well-drained soil with a thin layer of sand and compost.',
    fertilizer: 'Light nitrogen feed every 6–8 weeks in the growing season; mow regularly.',
  },
  field_crop: {
    watering: 'Follow the crop stage; avoid waterlogging except for paddy.',
    sunlight: 'Full sun.',
    soil: 'Well-prepared soil with organic manure.',
    fertilizer: 'As per soil test; split nitrogen doses across growth stages.',
  },
};
