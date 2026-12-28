const picture = new URL('./profile.png', import.meta.url);

export const html = `
<h1>Three days on the coast path</h1>
<p>From <b>Saltham</b> to <b>Merrow</b> along the cliffs, for four people with light packs. The plan is for <mark style="background-color: #fff1a8">the second week of May</mark>, when the inns are open and the path is dry.</p>
<h2>The days</h2>
<table>
  <tr><th>Day</th><th>From</th><th>To</th><th>Distance</th><th>Climb</th><th>Walking time</th></tr>
  <tr><td>1</td><td>Saltham harbour</td><td>Gull Point</td><td>14 km</td><td>420 m</td><td>3 h 30</td></tr>
  <tr><td>2</td><td>Gull Point</td><td>Thorn Bay</td><td>18 km</td><td>600 m</td><td>4 h 36</td></tr>
  <tr><td>3</td><td>Thorn Bay</td><td>Merrow church</td><td>11 km</td><td>240 m</td><td>2 h 36</td></tr>
  <tr><td colspan="3"><b>Together</b></td><td><b>43 km</b></td><td><b>1260 m</b></td><td><b>10 h 42</b></td></tr>
</table>
<p><img src="${picture}" alt="Height of the path over its 43 km, with the highest point, 190 m, in the middle of the second day"></p>
<h2>How the times were worked out</h2>
<p>By Naismith’s rule<sup><a role="doc-noteref" href="#n1">1</a></sup>: an hour for every five kilometres, and one more for every 600 metres of climb. For a distance <i>d</i> in kilometres and a climb <i>h</i> in metres that is</p>
<p>$$t = \\frac{d}{5} + \\frac{h}{600}$$</p>
<p>It allows for no rests, so count on two hours more each day.</p>
<h2>The tide on the second day</h2>
<p>The way across Thorn Bay is under water for about two hours on either side of high tide.<sup><a role="doc-noteref" href="#n2">2</a></sup> If it is closed, take the upper path:</p>
<ol>
  <li>Turn inland at the coastguard’s cottage.</li>
  <li>Follow the wall for a kilometre and a half.</li>
  <li>Come down again by the chapel.</li>
</ol>
<h2>Still to do</h2>
<ul data-type="taskList">
  <li data-type="taskItem" data-checked="true">Book the inn at Gull Point</li>
  <li data-type="taskItem" data-checked="false">Ask in Thorn Bay about supper for four</li>
  <li data-type="taskItem" data-checked="false">Look up high tide for the second day</li>
  <li data-type="taskItem" data-checked="false">Print this plan, one for each</li>
</ul>
<section role="doc-endnotes"><hr><ol>
  <li id="n1"><p>William Naismith, a Scottish climber, wrote it down in 1892.</p></li>
  <li id="n2"><p>High tide comes about 50 minutes later each day, so a table for the wrong day is of no use.</p></li>
</ol></section>
`;
