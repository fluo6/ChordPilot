// Only the exact public cover-art URL produced by our MusicBrainz lookup is portable.
function approvedOnlineCover(audio) {
  const url = audio?.coverUrl;
  return audio?.metadataSource === "MusicBrainz"
    && typeof url === "string"
    && /^https:\/\/coverartarchive\.org\/release\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/front-250$/i.test(url)
    ? url : "";
}
module.exports = { approvedOnlineCover };
