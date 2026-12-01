// Everyday English words that are also the names of popular emotes. A word in
// this list only becomes an emote when it's written with the emote's exact
// capitalisation, or when the streamer adds it as an alias ("Remap emotes").
// Without this, case-insensitive matching would turn "ok", "yes", "clap" or
// "life" in captions into images.
const WORDS = `
a about above after again against all also am an and any are as at away
back bad be because been before being below best better between big bit both but by
can cant come could day did do does doing done dont down during each else even ever every
few for from get go going gone good got great had has have having he her here hers him his how
i if im in into is it its just keep know last left let life like little long look lot love
made make man many maybe me might mine more most much must my myself never new next nice no nope nor not now
of off ok okay old on once one only or other our out over own please pretty put
quite rather really right said same say see she should so some still such sure
take than thank thanks that the their them then there these they thing think this those though through time to too
under until up us very wait want was way we well went were what when where which while who why will with would
yeah yes yep yet you your yours
again always another around ask before believe bring call care change close cool cry dead die eat end
face fail feel fine fire first free friend fun funny game give glad guess hand happy hard hate head hear help hey hi
hold home hope hot hug hype idea kill kind kiss laugh late leave lie listen lol lose loud luck mad mean mind miss money move
need nice night nod note omg open pain party pay people pick place play point power pray rage read real rest run sad
safe save scary scream send sit sleep slow smart smile sorry stop story strong stuck sus sweet talk tell thats thought
tired today together tomorrow true try turn ugh understand use wave weird win wish woah wow wrong yay yikes yo
clap dance drink cheers chill cope based cringe gg hello hmm huh lmao rip what
`;

export const COMMON_WORDS = new Set(WORDS.split(/\s+/).filter(Boolean));
