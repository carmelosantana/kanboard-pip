// Pip's window seat. Board identity is stable, activity changes only the contents.
(function (root) {
  'use strict'
  // Each keepsake comes with a piece of furniture to support it.
  const furnishings = [
    ['goldfish', 'aquarium'], ['gramophone', 'record cabinet'], ['score', 'piano'],
    ['fern', 'potting table'], ['telescope', 'tripod'], ['coffee pot', 'wood stove'],
    ['owl', 'bookcase'], ['cuckoo', 'pendulum clock'], ['ship', 'sea chest'],
    ['landscape', 'easel'], ['antenna', 'radio console'], ['dress', 'tailor’s dummy'],
    ['arcade', 'arcade cabinet'], ['loom', 'weaving frame']
  ]
  function identityFor(id) {
    const n = Math.imul(Number(id) + 5271, 0x9e3779b1)
    const seed = (n ^ (n >>> 16)) >>> 0
    const [keepsake, furniture] = furnishings[seed % furnishings.length]
    return {
      keepsake, furniture,
      window: ['arch', 'porthole', 'bay', 'loft', 'roundtop'][(seed >>> 4) % 5],
      layout: ['west', 'east', 'west alcove', 'east alcove'][(seed >>> 10) % 4],
      wall: (seed >>> 20) % 4,
      hanging: (seed >>> 23) % 5,
      rug: (seed >>> 26) % 4
    }
  }
  const packages = { empty:0, calm:1, busy:4, overloaded:7, blocked:3, 'just shipped':0, stale:2, unknown:null }
  const reactions = { clear:'follow', cloudy:'lookout', rain:'rain', snow:'play', storm:'worry', fog:'squint', unknown:'puzzle' }

  function scene(state, values, weather) {
    if (state.safeCopy !== false || (values['veil.active'] !== undefined && values['veil.active'] !== false)) {
      return {curtain:true, still:state.reducedMotion === true}
    }
    const room = state.room || {}
    const id = room.project_id
    const prefix = id === 0 ? 'board.global.' : 'board.current.'
    const read = key => values[prefix + key]
    const open = read('open_tasks')
    let load = 'calm'
    if (!Number.isInteger(open) || open < 0) load = 'unknown'
    else if (read('blocked_count') > 0) load = 'blocked'
    else if (read('pressure') >= 0.65 || read('net_inflow') >= 3 || read('wip_limit_ratio') >= 1) load = 'overloaded'
    else if (read('stale_count') > 0) load = 'stale'
    else if (read('in_progress') >= 3 || read('pressure') >= 0.4 || open >= 10) load = 'busy'
    else if (read('finishes_7d') > 0 && open === 0) load = 'just shipped'
    else if (open === 0) load = 'empty'

    const still = state.reducedMotion === true
    const hour = values['time.hour']
    const minute = Number.isInteger(state.minute) ? state.minute : 0
    const sky = weather.condition === 'other' ? 'unknown' : weather.condition || 'local'
    return {
      identity: identityFor(Number.isSafeInteger(id) ? id : 0), load, parcels: packages[load],
      weather: sky, night: weather.night, reaction: reactions[sky] || 'lookout',
      visitors: room.visitors, away: room.away, status: room.status, awayDown: room.away_down,
      time: Number.isInteger(hour) ? hour + minute / 60 : null, frost: values['weather.temp_band'] === 'cold',
      idle: !still && state.idle === true, arrived: still ? null : state.arrived, back: still ? null : state.back,
      atGlass: state.atGlass === true, still
    }
  }

  const W = 160, H = 96
  // A scanline mask clips the world outside to the shape of the glass.
  function draw(data, m, tick, sprite, model) {
    const room = m.identity || {}
    const mirror = room.layout?.startsWith('west')
    const cx = room.layout?.includes('alcove') ? 99 : 89
    let mask
    function dot(x,y,c=1) {
      if (x>=0 && x<W && y>=0 && y<H && (!mask || Math.abs(x-cx)<=mask[y]))
        data[y*W+(mirror ? W-1-x : x)] = c
    }
    function rect(x,y,w,h,c=1) {
      for (let j=y;j<y+h;j++) for (let i=x;i<x+w;i++) dot(i,j,c)
    }
    function box(x,y,w,h,b=1,c=0,d=1) {
      rect(x,y,w,h,b)
      rect(x+d,y+d,w-2*d,h-2*d,c)
    }
    function line(x,y,X,Y,c=1) {
      const n = Math.max(1,Math.abs(X-x),Math.abs(Y-y))
      for(let i=0;i<=n;i++) dot(x+Math.round((X-x)*i/n),y+Math.round((Y-y)*i/n),c)
    }
    function oval(x,y,w,h,c=1) {
      for(let j=-h;j<=h;j++) {
        const span = Math.round(w*Math.sqrt(1-j*j/(h*h)))
        rect(x-span,y+j,span*2+1,1,c)
      }
    }
    function shade(x,y,w,h,step=2,c=1) {
      for(let j=0;j<h;j++) for(let i=(j%2)*Math.floor(step/2);i<w;i+=step) dot(x+i,y+j,c)
    }
    function spark(x,y,c=1) {
      rect(x-2,y,5,1,c); rect(x,y-2,1,5,c)
    }
    function stamp(x,y,rows,c=1,scale=1,halo=0,readable=false) {
      if (mirror && readable) rows=rows.map(row=>[...row].reverse().join(''))
      for(let pass=halo?0:1;pass<=1;pass++)
        rows.forEach((row,j) => [...row].forEach((p,i)=>{
          if(p==='.') return
          const pad = pass ? 0 : halo
          rect(x+i*scale-pad,y+j*scale-pad,scale+pad*2,scale+pad*2,pass && p==='#'?c:1-c)
        }))
    }
    function interior() {
      rect(0,0,W,3)
      rect(0,4,W,1)
      // Timber, wallpaper, scattered bricks or stars.
      for(let y=9;y<60;y+=10) for(let x=(y%20===9?3:12);x<160;x+=20) {
        if(room.wall===0) { rect(x,y,1,7); dot(x+2,y+4) }
        if(room.wall===1) { dot(x,y); dot(x+1,y+1); dot(x-1,y+1); dot(x,y+2) }
        if(room.wall===2 && (x*3+y)%7<3) { rect(x,y,10,1); rect(x,y-2,1,2); rect(x+9,y+1,1,2) }
        if(room.wall===3) { dot(x,y); dot(x+2,y); dot(x+1,y+1) }
      }
      rect(0,58,W,2); rect(0,61,W,1)
      for(let x=0;x<160;x+=9) {
        rect(x,62,1,9); rect(x+2,62,1,9)
      }
      rect(0,71,W,2); rect(0,74,W,1)
      for(let j=0;j<3;j++) {
        const y=80+j*7
        rect(0,y,W,1)
        for(let x=10+(j*19)%31;x<W;x+=39) {
          line(x,y-5,x-2,y); rect(x+4,y-2,3,1); rect(x+11,y-4,7,1); dot(x+19,y-4)
        }
      }
      oval(cx-5,82,48,9); oval(cx-5,82,46,8,0); oval(cx-5,82,42,6); oval(cx-5,82,39,5,0)
      if(room.rug===1) shade(cx-29,80,50,5,3)
      if(room.rug===2) for(let x=cx-27;x<cx+20;x+=6) rect(x,80,2,5)
      if(room.rug===3) for(let i=1;i<4;i++) oval(cx-5,82,8*i,i,i%2)
      for(let x=cx-32;x<cx+26;x+=6) { rect(x,89,3,1); rect(x,91,3,1) }
    }
    function cat(x,y,pose,since) {
      const rows = sprite(pose,since)
      const scale = rows.length <= 26 && rows[0].length <= 32 ? 2 : 1
      oval(x,80,20,2)
      const X=x-Math.floor(rows[0].length*scale/2), Y=y+1-rows.length*scale
      // The body clears a wider edge than a raindrop or a question mark in Pip's paws.
      const body = rows.map((row,j) => [...row].map((p,i) => {
        let near=0
        for(let v=-1;v<2;v++) for(let u=-1;u<2;u++) near+=rows[j+v]?.[i+u]==='#'
        return near>5 ? 'o' : '.'
      }).join(''))
      stamp(X,Y,body,1,scale,1+scale)
      stamp(X,Y,rows,1,scale,1)
    }
    // A slow swing of n pixels. Each thing gets its own pace, so nothing moves in step.
    const sway = (pace,n=1,phase=0) => Math.round(n*Math.sin(tick/pace+phase))
    const glint = (x,y,phase,c=1) => (tick+phase)%28<20 ? spark(x,y,c) : dot(x,y,c)
    interior()
    if(m.curtain) {
      box(33,11,94,56,1,0,3)
      rect(26,9,108,4)
      for(let x=32;x<=120;x+=8) {
        rect(x,13,4,52); oval(x+3,64,4,4)
        rect(x+5,16,1,48)
      }
      rect(79,13,3,55)
      cat(80,79,'sleep',tick)
      return
    }
    const question = ['.###.','#...#','....#','...#.','..#..','.....','..#..']
    function glass() {
      const spans = []
      for(let y=10;y<=61;y++) {
        const d = y-10
        let w = 39
        switch(room.window) {
          case 'arch': w = Math.round(37*Math.sqrt(1-(Math.max(0,25-d)/26)**2)); break
          case 'porthole': w = Math.round(Math.sqrt(27**2-(d-26)**2)); break
          case 'loft': w = Math.min(38,d*2+2); break
          case 'bay': w = Math.min(42,32+d,94-d); break
          case 'roundtop': w = Math.min(35,22+2*d,29+d); break
        }
        spans[y] = w
      }
      for(let p=5;p>=1;p--) for(let y=10;y<=61;y++) {
        const w = spans[y]
        rect(cx-w-p,y-p,w*2+1+2*p,p*2+1,p===3||p===2?0:1)
      }
      mask = spans
      outside()
      if(m.frost) for(let y=40;y<=61;y++) {
        const deep=(y-38)>>1
        for(let i=0;i<deep;i++) if((i*3+y*5)%7<4-(i>>2)) for(const d of [-1,1]) dot(cx+d*(spans[y]-i),y,0)
      }
      if(room.window==='roundtop') {
        rect(cx-36,20,73,2)
        for(let x=-24;x<=24;x+=12) rect(cx+x,9,2,11)
        for(const x of [-25,24]) rect(cx+x,20,2,42)
      }
      if(room.window==='bay') for(const x of [-30,29]) {
        rect(cx+x,9,3,55); rect(cx+x+1,11,1,51,0)
        rect(cx+(x<0?-44:32),31,14,2)
      }
      if(room.window==='arch') for(const d of [-1,1]) {
        line(cx+20*d,10,cx+37*d,32); line(cx+16*d,10,cx+37*d,36)
      }
      mask = null
      if(room.window==='porthole') {
        for(let i=0;i<12;i++) {
          const a = Math.PI*i/6
          const x=cx+Math.round(30*Math.sin(a)),y=36+Math.round(30*Math.cos(a))
          oval(x,y,2,2); dot(x,y,0)
        }
      } else {
        const w=spans[61]+7
        box(cx-w,63,w*2+1,5); rect(cx-w+1,68,w*2-1,2)
        for(const x of [-w+6,w-8]) rect(cx+x,68,4,4)
      }
    }
    function outside() {
      const sky = m.weather, night = +m.night, fg = 1-night
      rect(cx-44,9,89,54,night)
      if(night) for(let i=0;i<32;i++) {
        const x=cx-40+(i*37)%81,y=11+(i*13)%28
        // One star at a time dims.
        if(i===(tick>>3)%32) continue
        if(i%9===0) spark(x,y,0); else dot(x,y,0)
      }
      if(sky==='clear' || sky==='cloudy') {
        // Rises on the left and sets on the right, whichever way the room faces.
        const day = m.time===null ? 0.7 : Math.max(0,Math.min(1,night ? ((m.time+4)%24)/10 : (m.time-6)/14))
        const sun = cx+(mirror?-1:1)*Math.round(24*day-12), top = 27-Math.round(5*Math.sin(Math.PI*day))
        oval(sun,top,6,6,fg)
        if(night) oval(sun+3,top-2,5,5)
        else {
          oval(sun,top,4,4,0)
          for(let i=0;i<8;i++) {
            const dx=Math.sin(i*Math.PI/4),dy=Math.cos(i*Math.PI/4)
            line(sun+Math.round(8*dx),top+Math.round(8*dy),sun+Math.round(10*dx),top+Math.round(10*dy))
          }
        }
      }
      function cloud(x,y,rain) {
        for(let k=1;k>=0;k--) {
          const c = k||rain ? fg : night
          oval(x-6,y,5+k,3+k,c); oval(x,y-2,5+k,5+k,c); oval(x+6,y,4+k,3+k,c)
          rect(x-6,y,13,4+k,c)
        }
      }
      const drift=Math.round(Math.sin(tick/24)*4)
      if(sky==='clear') {
        cloud(cx-21+drift,26,false)
        if(!night) for(const [i,x,y] of [[0,-31,20],[1,-24,17],[2,-26,23]])
          stamp(cx+x+drift,y,(tick+i*5)%16<3 ? ['.....','##.##','..#..'] : ['#...#','.#.#.','..#..'],fg)
      }
      if(['cloudy','rain','snow','storm'].includes(sky)) {
        cloud(cx-13+drift,24,sky==='storm')
        cloud(cx+7+drift,sky==='cloudy'?29:20,sky==='storm'||sky==='rain')
        if(sky==='cloudy') cloud(cx+25+drift,25,false)
      }
      if(sky==='unknown') {
        shade(cx-42,9,84,34,5,fg)
        box(cx-6,15,15,20,fg,night)
        stamp(cx-3,18,question,fg,2,0,true)
      } else {
        for(let x=-44;x<45;x++) {
          const y=Math.round(36+Math.sin(x/6)*3+Math.cos(x/4)*2)
          rect(cx+x,y,1,18,night)
          for(let j=y;j<51;j++) if((j+x)%2===0) dot(cx+x,j,fg)
          dot(cx+x,y,fg)
        }
        for(const [x,y] of [[-33,34],[-26,30],[-22,37],[-9,39],[31,32],[25,38],[36,37]]) {
          for(let j=0;j<12;j++) {
            const w=Math.floor((j%4+j)/3)
            rect(cx+x-w,y+j,1+w*2,1)
          }
          rect(cx+x,42,1,10)
        }
      }
      if(room.window==='loft' && sky!=='unknown') {
        // City roofline behind the near house.
        for(let j=0;j<9;j++) {
          const x=cx-34+j*8, y=28+(j*17)%13
          rect(x,y,7,20); rect(x+2,y-3,1,3)
          for(let k=y+2;k<48;k+=4) for(let i=1;i<7;i+=3) {
            if((i+k+j)%3) rect(x+i,k,1,2,0)
          }
        }
      }
      if(room.window==='porthole' && sky!=='unknown') {
        rect(cx-31,35,63,14,night)
        rect(cx-33,35,66,1,fg)
        for(let i=0;i<22;i++) rect(cx-29+(i*17)%51,37+(i*7)%12,3+i%5,1,fg)
        const bob=sway(9)
        for(let j=0;j<9;j++) rect(cx-13-Math.floor(j/2),24+j+bob,1+Math.floor(j/2),1,fg)
        rect(cx-19,33+bob,11,2,fg)
      }
      if(sky==='fog') for(let i=0;i<8;i++) {
        const x=cx+(i*17)%26-34+drift
        rect(x,16+i*4,40,2,night); rect(x+4,16+i*4,21+i*2,1,fg); rect(x+42,16+i*4,6,1,fg)
      }
      if(['storm','rain','snow'].includes(sky)) for(let i=0;i<36;i++) {
        const col=i%12, row=Math.floor(i/12)
        const y=12+(row*10+(col*col+col*4)%11+(sky==='snow'?tick>>1:tick))%30
        const x=cx-40+col*7+row*2+(sky==='snow'?0:Math.floor((30-y)/3))
        if(sky==='snow') {
          if(i%5===1) spark(x,y,fg); else rect(x,y,2,2,fg)
        } else line(x,y,x-2,y+4,fg)
      }
      if(sky==='storm') stamp(cx,23,['....#####','...#####.','..#####..','.#####...','#########','....####.','...####..','..####...','..###....','.##......','.#.......','#........'],fg,1,1)
      // A little house across the lane. Three panes show activity elsewhere.
      rect(cx-45,48,91,16,0); rect(cx-45,49,91,1)
      const house=cx+11
      rect(house+4,37,2,5)
      for(let j=0;j<7;j++) rect(house-2-j,36+j,5+2*j,1)
      rect(house-7,43,15,7)
      if(m.awayDown) stamp(house-2,41,['.###.','.###.','.###.','..#..','.....','.##..','.##..'],0,1,0,true)
      else if(m.away!=null) for(let i=0;i<3;i++) {
        // A lit pane for each visitor elsewhere, a drawn blind for nobody. No panes: nobody is counting.
        rect(house-5+4*i,44,3,i<m.away?4:1,0)
        if(i<m.away) rect(house-4+4*i,44,1,4)
      }
      if(m.away>0 && !m.awayDown) for(let i=0;i<3;i++) {
        const up=((tick>>1)+i*5)%15
        rect(house+4+(up>>2),34-up,3,3,night); dot(house+5+(up>>2),35-up,fg); if(up>6) dot(house+6+(up>>2),34-up,fg)
      }
      if(sky==='snow') { line(house-8,41,house-2,35,0); line(house+2,35,house+8,41,0) }
      rect(cx-45,59,91,1)
      for(let x=-40;x<40;x+=7) rect(cx+x,60,3,1)
      if(sky==='snow') {
        for(let x=-39;x<40;x+=4) oval(cx+x,61,3,1+Math.abs(x)%2,0)
      }
      // A street lamp marks a lane somebody counts, so an empty one is news and no lamp means no answer.
      if(m.visitors!=null) {
        rect(cx-24,46,3,14,0); rect(cx-23,46,1,14); rect(cx-25,43,5,4,0); rect(cx-24,43,3,3); dot(cx-23,44,0)
        if(night) for(const d of [-1,1]) { dot(cx-23+d*4,44,0); dot(cx-23+d*3,47,0) }
      }
      if(m.visitors>3) stamp(cx+21,44,['.#.','###','.#.'],1,1,1)
      for(let i=0;i<Math.min(m.visitors,3);i++) {
        const x=cx+10+i*7+Math.round(Math.sin(tick/9)*2)
        const walk = (i+Math.floor(tick/3))%2
        stamp(x,50,['.###.','####.','.##..','.###.','####.','#.##.','.###.',walk?'..##.':'.#.#.',walk?'..##.':'#..##'],1,1,1)
      }
    }
    function signal() {
      const down=m.status==='down', recovered=m.status==='recovered'
      const swing=recovered?sway(3):0
      line(9,0,9+swing,10); line(21,0,21+swing,10)
      rect(6+swing,11,20,15)
      box(5+swing,9,20,15,1,+down,2)
      if(m.status==='unknown') stamp(mirror?13:12,13,question,1,1,0,true)
      if(m.status==='up') stamp(10,13,['.........#','........##','.......###','#.....###.','##...###..','###.###...','.#####....','..###.....'],1,1,0,true)
      if(down) {
        rect(13,12,4,5,0); rect(14,17,2,1,0); rect(14,19,2,2,0)
        for(const d of [-1,1]) { line(15+d*12,15,15+d*16,13); line(15+d*12,18,15+d*16,20) }
      }
      if(recovered) {
        stamp(10+swing,12,['....##....','..######..','.##....##.','.##....##.','.##....##.','##########','##########','..........','....##....'])
        glint(29,11,0); glint(30,21,14)
      }
    }
    glass()
    function leaves(X,y,len) {
      for(let i=0;i<len;i++) {
        const x = X+(i>len/2 ? sway(13,1,X) : 0)
        const dir=i%2===0 ? 1 : -1
        rect(x,y+i*4,1,5)
        oval(x+dir*3,y+i*4+1,3,2)
        dot(x+dir*6,y+i*4+3)
      }
    }
    function plant(x,y,large=false) {
      const s=large?2:1
      for(const d of [-1,1]) for(let j=0;j<3;j++) {
        const X=x+d*(2+3*j)*s+(j ? 0 : sway(11,1,x)),Y=y-(large?15-j*4:13-j*4)*s+(large?10:0)
        line(x,y,X,Y)
        oval(X,Y,3*s,2*s)
        line(X,Y,X+d*3*s,Y-2*s)
        dot(X,Y,0)
      }
      rect(x-6,y,13,3); box(x-5,y+3,11,8,1,0,2); rect(x-2,y+5,2,4)
    }
    function table(top,style='drawers') {
      rect(7,top,4,78-top); rect(36,top,4,78-top)
      box(4,top,39,5,1,0,2)
      if(style==='open') rect(8,top+5,31,2)
      else {
        box(7,top+5,33,70-top,1,0,2)
        if(style==='drawers') for(let y=top+7;y<72;y+=7) {
          rect(9,y+5,29,1); rect(21,y+1,5,2)
        }
        if(style==='records') for(let x=10;x<=36;x+=4) {
          rect(x,top+6,2,67-top); dot(x,top+9,0)
        }
      }
    }
    function keepsake() {
      oval(23,78,21,2)
      switch(room.keepsake) {
        case 'arcade': {
          const step=[0,2,4,6,4,2][(tick>>2)%6]
          rect(6,24,32,54); box(4,24,36,10,1,0,2)
          for(let i=9;i<38;i+=6) spark(i,29)
          rect(9,37,26,17,0)
          for(const x of [11,19]) stamp(x+step,39,['#.#.#','#####','#o#o#','.#.#.'])
          stamp(24-step,51,['..#..','#####']); box(4,56,36,8,1,0,2)
          oval(11,58,2,2); rect(11,58,1,5); rect(25,59,2,2); rect(30,59,2,2)
          box(14,66,16,10); rect(17,68,4,6); rect(23,68,4,6)
          break
        }
        case 'loom':
          rect(4,25,4,53); rect(38,25,4,53)
          box(7,27,32,45); rect(2,25,42,4); rect(2,69,42,4)
          for(let x=9;x<38;x+=2) rect(x,29,1,19)
          for(let y=48;y<69;y++) for(let x=8;x<38;x++) if((y+Math.abs(x-23))%9<4) dot(x,y)
          rect(6,46,34,3); stamp(20+sway(7,9),43,['.####.','##oo##','.####.'])
          break
        case 'gramophone':
          table(56,'records')
          rect(11,52,25,4); rect(14,50,16,2)
          rect(32,40,3,13); rect(25,46,9,2); rect(25,47,2,3)
          for(let i=0;i<20;i++) {
            const h=2+Math.floor(i*i/42)
            rect(32-i,38-h,1,1+2*h)
          }
          oval(13,38,7,12); oval(13,38,5,10,0); oval(15,39,3,7)
          line(19,33,29,37,0); line(19,44,27,40,0)
          for(let i=0;i<2;i++) {
            const up=((tick>>1)+i*13)%26
            if(up<13) stamp(37+sway(4,1,i),42-up,['.##','.#.','.#.','##.','##.'],1,1,1)
          }
          break
        case 'telescope':
          for(const dx of [-16,0,16]) for(let d=-1;d<2;d++) line(23+d,49,23+dx+d,77)
          rect(14,62,18,2)
          for(let i=0;i<33;i++) {
            const h=i<6?2:i<17?4:i<30?6:8
            const y=52-Math.floor(i/2)
            rect(6+i,y-h,1,h*2+1)
            if(i>7 && i<29) dot(6+i,y-h+2,0)
            if(i===16||i===29) rect(6+i,y-h+1,1,h*2-1,0)
          }
          oval(23,50,5,5); oval(23,50,2,2,0); dot(23,50)
          glint(47,27,0); glint(34,18,14)
          break
        case 'coffee pot':
          rect(32,0,8,51); rect(34,2,1,46,0); rect(31,21,10,3)
          rect(10,73,4,5); rect(34,73,4,5)
          rect(7,46,34,28); box(5,44,38,5,1,0,2)
          box(10,51,28,17,0,1)
          for(let i=0;i<16;i++) {
            const h=2+i*3%8+sway(2,1,i*2)
            rect(16+i,67-h,1,h,0)
          }
          rect(16,70,16,1,0)
          oval(19,39,7,5); box(12,31,14,9,1,0,2); rect(12,37,14,6)
          rect(16,35,6,2); line(13,42,6,35); line(13,41,6,35)
          for(let i=0;i<4;i++) rect(7+((i+(tick>>2))%2),24+i*2,1,2)
          break
        case 'fern':
          table(56,'open')
          plant(24,46,true); plant(12,67); plant(31,67)
          break
        case 'owl':
          box(5,35,37,43,1,0,3)
          for(let j=0;j<3;j++) {
            const y=49+j*12
            rect(7,y,34,2)
            for(let i=0;i<6;i++) {
              const h=6+(i*3+j)%5
              box(9+5*i,y-h,5,h,1,i%3===1?1:0)
              rect(10+5*i,y-3,2,1,i%3===1?0:1)
            }
          }
          // Wide awake. It watches the street when somebody is there.
          stamp(26,23,['#.........#','##..###..##','###########',...(tick%46>43
            ? ['###########','#ooo###ooo#','###########']
            : ['#ooo###ooo#',m.visitors>0 && tick%46>16?'#oo####oo##':'#o#o###o#o#','#ooo###ooo#']),'#####o#####','.####o####.','.##o###o##.','.####o####.','..#######..','...##.##...'],1,1,1)
          break
        case 'goldfish':
          table(60)
          box(4,32,39,28,1,0,2); rect(4,31,39,4); rect(6,38,35,1)
          shade(6,55,35,3)
          stamp(13+Math.round(3*Math.sin(tick/9)),43,['......####....','#...########..','##.#######o##.','##############','##.##########.','#...#######...','.......##.....'])
          box(31,53-(tick>>1)%14,3,3); dot(28,51-((tick>>1)+6)%14); leaves(10,48,2); leaves(35,49,2)
          break
        case 'antenna':
          table(57,'open')
          line(11,23+7,23,39); line(23,39,40,18)
          oval(40,18,2,2); oval(11,30,2,2)
          if(tick%40<20) for(let i=0;i<=(tick%40>>2)%3;i++) for(const d of [-1,1]) rect(40+d*(4+i*2),17-i,1,3+i*2)
          box(5,37,36,21,1,0,3)
          oval(16,47,7,7); shade(11,43,11,9,2,0)
          box(25,42,11,5); rect(30+sway(15,3),43,1,3)
          for(const x of [27,34]) { oval(x,51,2,2); dot(x,51,0) }
          break
        case 'dress':
          rect(22,28,3,48); oval(23,28,3,3); oval(23,76,11,2)
          for(let j=0;j<34;j++) {
            const w=j<3?4+j*2:j<12?11-Math.floor(j/2):6+Math.floor((j-12)/2)
            rect(23-w,32+j,2*w+1,1)
          }
          rect(17,44,13,2,0)
          for(const x of [-11,-5,0,5,11]) line(23+Math.round(x/3),50,23+x+sway(10),64,0)
          for(let y=35;y<43;y+=3) dot(23,y,0)
          break
        case 'score':
          rect(5,41,39,27); rect(6,68,4,10); rect(39,68,4,10)
          box(8,44,33,11,0,1); rect(4,56,41,10)
          for(let i=0;i<10;i++) {
            rect(6+4*i,58,3,6,0); if(i%3) rect(5+4*i,57,3,4)
          }
          // It plays itself a phrase, then rests.
          if(tick%70<36) rect(6+4*[2,4,6,5,3,7][(tick%70)/6|0],62,3,2)
          for(const x of [14,24]) {
            box(x,38,11,14); rect(x+3,41,6,1);rect(x+2,44,6,1);rect(x+2,47,4,1)
          }
          break
        case 'ship':
          table(57)
          rect(10,54,27,3); rect(22,24,2,28); rect(34,34,1,16)
          for(let i=0;i<7;i++) rect(4+i,48+i,39-2*i,1)
          for(let i=0;i<17;i++) {
            rect(19-i,30+i,i+1,1); rect(26,29+i,1+Math.floor(i/3),1)
            dot(19-i,31+i,0)
          }
          for(let x=12;x<38;x+=5) rect(x,50,2,2,0)
          rect(24,24,5,4); rect(29,24+sway(2),4,4); rect(31,25+sway(2),2,2,0)
          break
        case 'landscape':
          for(const d of [-1,1]) for(let i=-1;i<2;i++) line(23+i,26,23+d*15+i,77)
          rect(22,26,3,48)
          box(5,33,37,28,1,0,2)
          oval(30,41,4,4)
          // Painted from life: a moon by night, and still wet.
          if(+m.night) oval(32,40,3,3,0)
          for(let i=0;i<31;i++) {
            const h=Math.max(3,16-Math.abs(9-i),10-Math.abs(25-i))
            rect(8+i,58-h,1,h); if(i%2) dot(8+i,60-h,0)
          }
          rect(3,61,41,3)
          rect(14,64,3,9,0); rect(15,64,1,1+((tick>>2)%7))
          break
        case 'cuckoo':
          rect(14,43,20,34); rect(10,74,28,4); box(17,48,14,24)
          {
            const swing=sway(2.5,2)
            line(24,49,24+swing,64); oval(24+swing,64,3,3)
          }
          for(let i=0;i<17;i++) rect(24-i,20+i,2*i+1,1)
          oval(24,39,12,12); oval(24,39,9,9,0)
          for(const [turn,len] of m.time===null ? [] : [[m.time/12,5],[m.time%1,7]])
            line(24,39,24+(mirror?-1:1)*Math.round(len*Math.sin(turn*2*Math.PI)),39-Math.round(len*Math.cos(turn*2*Math.PI)))
          for(const d of [-1,1]) { dot(24,39+d*8); dot(24+d*8,39) }
          break
      }
    }
    if(room.hanging===0) { leaves(154,5,8); leaves(146,5,4) }
    if(room.hanging===1) {
      rect(151,0,1,18); oval(151,21,7,6); rect(142,22,18,2); oval(151,25,3,2)
      if(+m.night) for(const d of [-1,0,1]) line(151+d*6,29,151+d*8,32)
    }
    if(room.hanging===2) { leaves(155,5,12); leaves(148,5,7); leaves(141,5,3) }
    if(room.hanging===3) {
      for(const [x,h] of [[146,14],[156,23],[151,32]]) { const X=x+sway(12,1,x); line(x,0,X,h); spark(X,h); oval(X,h,1,2) }
    }
    if(room.hanging===4) {
      line(150,4,150,12); oval(150,17,7,6); oval(150,21,5,5)
      rect(146,16,3,2,0); rect(152,16,3,2,0); rect(148,22,5,1,0)
    }
    keepsake()
    if(m.status) signal()
    // Leave the glass and its street unobstructed. Small mementos sit on the floorboards.
    for(let i=0;i<model.trophies;i++) stamp(3+i*6,85,['#####','#o#o#','.###.','..#..','.###.'],1,1,1)
    for(let i=0;i<model.prints;i++) stamp(154-i*7,87,['#####','#ooo#','#o#o#','#####'],1,1,1)
    box(44,77,8,6,1,0,2)
    rect(47,74-model.plant*3,2,4+model.plant*3)
    for(let i=0;i<model.plant;i++) oval(48+(i%2?3:-3),74-i*3,3,1)
    if(model.plant===4) spark(48,61)
    function parcel(x,y,i) {
      rect(x-1,y-1,20,15,0)
      box(x,y,18,13,1,0,2); rect(x,y+4,18,1)
      rect(x+7,y,4,12); rect(x+8,y+1,1,9,0)
      if(i%2) rect(x+3,y+7,3,2)
    }
    if(m.load==='empty') {
      line(149,47,139,74); line(150,47,140,74)
      for(let i=0;i<6;i++) line(137+i,73,131+i*2,83)
      rect(136,75,7,2)
      glint(128,72,0); glint(136,78,9); glint(139,65,18)
    } else if(m.load==='unknown') {
      box(123,61,27,23,1,0,2)
      shade(125,63,23,19,3); rect(129,64,15,16,0); stamp(132,65,question,1,2,0,true)
    } else if(m.load==='just shipped') {
      for(let i=0;i<7;i++) {
        const x=36+i*16,y=8+Math.round(Math.sin(i*Math.PI/6)*10)
        if(i) line(x-16,8+Math.round(Math.sin((i-1)*Math.PI/6)*10),x,y)
        for(let j=0;j<8;j++) rect(x-4+(j>>1),y+j,9-2*(j>>1),1)
      }
      for(const [x,y] of [[52,56],[57,47],[114,41],[107,34],[124,76],[139,66]]) glint(x,y,x)
    } else {
      for(let j=0;j<m.parcels;j++) {
        const col=j%2,row=j>>1
        // The one on top of an overloaded stack never quite settles.
        parcel(120+19*col+(row%2)*2+(j===6 ? 8+sway(3) : 0),71-row*13+col,j)
      }
      if(m.load==='overloaded'||m.load==='busy') {
        for(let j=0;j<(m.load==='busy'?2:5);j++) {
          const x=106+9*j,y=82+(j%2)*3
          box(x,y,13,8); rect(x+3,y+2,7,1); rect(x+3,y+4,4,1)
        }
      }
      if(m.load==='blocked') {
        rect(114,66,46,11)
        for(let x=116;x<166;x+=8) for(let j=0;j<4;j++) line(x+j,68,x+j-6,74,0)
        box(131,57,11,14,1,0,3); box(128,64,17,13,0,1)
        oval(136,69,2,2,0);rect(135,69,3,5,0)
      }
      if(m.load==='stale') {
        for(let i=1;i<6;i++) {
          line(159,44,159-5*i,72)
          line(159,44+i*5,159-i*5,44+i*5)
        }
        oval(128,65,9,9); oval(128,65,7,7,0)
        line(128,65,128,60); line(128,65,132,68)
        const drop=50+sway(16,5)
        line(152,44,152,drop); rect(151,drop,3,2); dot(150,drop+2); dot(154,drop+2)
      }
    }

    if (m.atGlass) return
    // The brain owns active poses. Between them Pip looks out, minds the load and rests.
    // Pip waves only at somebody: a visitor who just turned up, or you coming back.
    const ambient = !model.pose || ['groom','lookout','walk','rain'].includes(model.pose)
    const beats = [[0,m.reaction], [26,'breathe'], [28,'lookout'], [66,'breathe'], [68,({empty:'stretch', busy:'read',
      overloaded:'stress', blocked:'worry', stale:'clock', unknown:'puzzle', 'just shipped':'hop'})[m.load] || 'breathe'], [92,'breathe'], [94,model.pose || 'groom']]
    let beat = tick % 168, script = beats
    if (m.idle) { script = [[0,'doze']]; beat = tick }
    if (m.arrived >= 0 && m.arrived < 26 && m.arrived != null) { script = [[0,'lookout'], [14,'wave'], [24,'breathe']]; beat = m.arrived }
    if (m.back >= 0 && m.back < 18 && m.back != null) { script = [[0,'stretch'], [6,'wave'], [16,'breathe']]; beat = m.back }
    const [from,pose] = ambient ? script.filter(([at]) => at<=beat).pop() : [0,model.pose]
    const lean = ambient && pose==='lookout' ? Math.max(0,Math.min(3,beat-from,(script===beats?66:14)-beat)) : 0
    cat(cx-8+lean,79-lean,pose,ambient ? beat-from : tick)
  }

  const api = {scene, draw, identityFor}
  if (typeof module === 'object' && module.exports) module.exports = api
  else root.PipRoom = api
})(typeof window !== 'undefined' ? window : globalThis)
