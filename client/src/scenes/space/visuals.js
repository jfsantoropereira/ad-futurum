import * as THREE from 'three';
import { PALETTE } from '../../gfx/toon.js';

const globeVertex = /* glsl */`
  varying vec3 localPoint;
  varying vec3 localEye;
  varying vec3 shapeNormal;
  varying vec2 mapUv;
  uniform vec3 eye;

  void main() {
    localPoint = position;
    localEye = eye;
    shapeNormal = normal;
    mapUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
  }
`;

const globeFragment = /* glsl */`
  uniform sampler2D atlas;
  uniform bool mapped;
  uniform int style;
  uniform vec3 tint, atmosphere, night, sea, grass, sand, rock, ice, accent;
  uniform vec3 sunlight, approachSun, regionCenter, regionEast, regionNorth;
  uniform float approach, regionScale;
  uniform sampler2D regionalMap;
  uniform vec3 sites[2];
  uniform float siteSizes[2];
  uniform float clock;
  uniform float rimStrength;
  uniform float seed;
  varying vec3 localPoint;
  varying vec3 localEye;
  varying vec3 shapeNormal;
  varying vec2 mapUv;

  float grain(vec3 p) {
    vec3 cell = floor(p);
    vec3 w = fract(p);
    w = w*w*(3.-2.*w);
    vec4 h = vec4(0., 1., 37., 38.) + dot(cell, vec3(1.,37.,113.));
    vec4 a = fract(sin(h*1.347)*4375.854);
    vec4 b = fract(sin((h+113.)*1.347)*4375.854);
    vec4 u = mix(a, b, w.z);
    return mix(mix(u.x, u.y, w.x), mix(u.z, u.w, w.x), w.y);
  }

  float band(float x, float edge) {
    return smoothstep(edge-.025, edge+.025, x);
  }

  vec3 earth(vec3 n) {
    if (!mapped) {
      float terrain = grain(n*3.1) + .32*grain(n*9.) + .10*grain(n*27.);
      vec3 ground = mix(grass, sand, band(terrain, .80)*(1.-smoothstep(.1,.8,abs(n.y))));
      return mix(mix(sea, ground, band(terrain, .64)), ice, band(abs(n.y), .94));
    }
    vec3 c = texture2D(atlas, mapUv).rgb;
    float value = max(c.r, max(c.g, c.b));
    float water = (1.-smoothstep(.005,.018,c.g-c.b))*(1.-smoothstep(.032,.102,value));
    float desert = smoothstep(.025,.20,c.r-.55*c.g);
    float snow = smoothstep(.48,.82,c.b) * smoothstep(.06,.21,c.b/max(value,.001));
    float terrain = .70+.18*band(value,.075)+.16*band(value,.20)+.11*band(value,.36);
    vec3 land = mix(grass, sand, desert)*terrain;
    vec3 ocean = sea * (.83 + .30*smoothstep(.004,.065,value));
    return mix(mix(land, ocean, water), ice, snow);
  }

  vec3 mars(vec3 n) {
    vec3 c = mapped ? texture2D(atlas, mapUv).rgb : vec3(.09+.28*grain(n*7.)+.14*grain(n*21.), .11, .08);
    float dust = .13+.23*band(c.r,.13)+.23*band(c.r,.24)+.19*band(c.r,.36)
      +.17*smoothstep(.13,.43,c.r);
    float frost = smoothstep(.25,.63,c.b)*smoothstep(.80,.91,abs(n.y));
    return mix(mix(rock, tint, dust), ice, frost*.82);
  }

  vec3 otherBody(vec3 n) {
    float paint = .55*grain(n*7.)+.28*grain(n*18.)+.17*grain(n*45.);
    if (style == 3) {
      float strata = .55 + .25*sin(n.y*28.+paint*.8) + .13*sin(n.y*63.-paint);
      return tint*(.72+.15*band(strata,.34)+.16*band(strata,.54)+.15*band(strata,.73));
    }
    return tint*(.72+.18*band(paint,.42)+.17*band(paint,.57)+.14*band(paint,.71));
  }

  #ifdef NATURAL_MOON
  float basin(vec3 n, vec3 center, float size) {
    float d = length(n-normalize(center))/size;
    return .30*band(d,.90) + .13*(1.-smoothstep(.025,.18,abs(d-1.)));
  }

  vec3 moonSurface(vec3 n) {
    if (style == 5 && mapped) {
      vec3 albedo = texture2D(atlas,mapUv).rgb;
      float value = dot(albedo,vec3(.21,.72,.07));
      return tint*(.46+.22*band(value,.10)+.20*band(value,.20)+.20*band(value,.35));
    }
    vec3 p = n + vec3(seed*.27,seed*.51,seed*.73);
    float paint = .65*grain(p*6.)+.25*grain(p*17.)+.10*grain(p*51.);
    float mottling = .72+.16*band(paint,.39)+.18*band(paint,.58);
    if (style == 6) {
      float patches = grain(p*10.)+.25*grain(p*29.);
      vec3 sulfur = mix(tint,vec3(.66,.23,.052),.65*band(patches,.78));
      return mix(sulfur,vec3(.16,.079,.038),.82*band(patches,.95))*mottling;
    }
    if (style == 7 || style == 8) {
      float seams = abs(sin(15.*dot(n,vec3(.8,.52,.34))+3.*grain(p*5.)));
      float crossSeams = abs(sin(17.*dot(n,vec3(-.20,.37,.89))+2.6*grain(p*5.)));
      float cracks = max((1.-smoothstep(.04,.15,seams))*band(paint,.42),
        (1.-smoothstep(.03,.10,crossSeams))*.57);
      return tint*mottling*mix(1.,style == 7 ? .49 : .72,cracks);
    }
    if (style == 9) {
      float haze = .89+.065*band(.49+.30*sin(n.y*14.+paint),.49);
      return mix(tint*1.08,tint*haze,band(abs(n.y),.68));
    }
    if (style == 12) {
      return tint*mottling*mix(.32,1.,smoothstep(-.28,.30,n.z+.5*paint-.25));
    }
    if (style == 13) {
      float frost = band(n.y*.72+.30*paint,-.03);
      return mix(tint*vec3(.71,.71,.81),tint,frost)*mottling;
    }
    float surface = basin(n,vec3(.55,.40,-.80),.11)
      + basin(n,vec3(.77,-.58,.49),.14) + basin(n,vec3(-.40,.47,.70),.20)
      + basin(n,vec3(.19,.54,.35),style == 11 ? .47 : .11);
    return tint*mottling*clamp(.58+surface,.60,1.19);
  }
  #endif

  void main() {
    vec3 n = normalize(localPoint);
    vec3 view = normalize(localEye-localPoint);
    float limb = clamp(dot(n,view),0.,1.);
    if (style == 4) {
      float paint = .88+.12*grain(n*29.);
      gl_FragColor = vec4(tint*paint + vec3(.10,.045,.012)*band(limb,.46), 1.);
    } else {
      #ifdef NATURAL_MOON
      vec3 surface = moonSurface(n);
      float facing = dot(style == 10 ? normalize(shapeNormal) : n, sunlight);
      #else
      vec3 surface = style == 1 ? earth(n) : style == 2 ? mars(n) : otherBody(n);
      float facing = dot(n, normalize(mix(sunlight, approachSun, approach)));
      vec2 region = vec2(dot(n, regionEast), dot(n, regionNorth)) * regionScale;
      if (regionScale > 0. && dot(n, regionCenter) > 0.) {
        vec3 paint = texture2D(regionalMap, region + .5).rgb;
        float edge = 1. - smoothstep(.30, .50, max(abs(region.x), abs(region.y)));
        surface = mix(surface, paint, edge * approach);
      }
      #endif
      float terminator = smoothstep(-.045,.050,facing);
      float light = .76 + .105*band(facing,.18)+.11*band(facing,.44)+.09*band(facing,.73);
      vec3 shade = surface*vec3(.16,.19,.26)+night*.33;
      #ifndef NATURAL_MOON
      if (style == 2) {
        float iceLight = max(0., surface.b - surface.r * .55);
        vec3 blueShade = vec3(.024,.034,.086) + surface.r * vec3(.089,.127,.211)
          + iceLight * vec3(.26,.30,.35);
        shade = mix(shade, blueShade, approach);
      } else if (style == 1 && regionScale > 0. && dot(n, regionCenter) > .99) {
        // The pad, production site and towns on either side of the bay.
        vec2 km = region * 48.;
        float lamps = exp(-dot(km, km) * 2.) + exp(-dot(km + vec2(3., 1.), km + vec2(3., 1.)) * .7);
        float town = min(length((km - vec2(-19., 2.)) * vec2(.21,.34)),
          length((km - vec2(-8., 15.)) * vec2(.32,.55)));
        float blocks = smoothstep(.69,.87,grain(vec3(km*5.5,.1))) * exp(-town*town);
        shade += vec3(.23,.128,.053) * (lamps + blocks*.55) * approach;
      }
      #endif
      vec3 day = surface*light;
      vec3 color = mix(shade,day,terminator);
      float rim = pow(1.-limb,3.1)*rimStrength;
      color = mix(color, atmosphere, rim*(.26+.74*terminator));
      color += atmosphere*rimStrength*.10*(1.-smoothstep(.015,.16,abs(facing)));

      for (int i=0; i<2; ++i) {
        if (siteSizes[i] > 0.) {
          float d = length(n-sites[i])/siteSizes[i];
          float pulse = .5+.5*sin(clock*2.4-float(i)*.6);
          float radius = .75+.23*pulse;
          float ring = 1.-smoothstep(.08,.19,abs(d-radius));
          float halo = 1.-smoothstep(.10,.86,abs(d-radius));
          float center = 1.-smoothstep(.10,.30,d);
          color = mix(color,accent,max(center*.94,(.67+.21*pulse)*ring+halo*.11));
        }
      }
      gl_FragColor = vec4(color, 1.);
    }
    #include <colorspace_fragment>
  }
`;

const fallbackAtlas = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
fallbackAtlas.needsUpdate = true;

function tint(hex) {
  return { value: new THREE.Color(hex) };
}

export function globeMaterial(id, planet, atlas, sites) {
  const style = planet.style
    ? ['lunar', 'sulfur', 'cracks', 'grooves', 'haze', 'rock', 'mimas', 'twoTone', 'frost', 'craters'].indexOf(planet.style) + 5
    : id === 'earth' ? 1 : id === 'mars' ? 2
    : id === 'sun' ? 4 : ['jupiter', 'saturn', 'uranus', 'neptune'].includes(id) ? 3 : 0;
  return new THREE.ShaderMaterial({
    defines: planet.style ? { NATURAL_MOON: 1 } : {},
    uniforms: {
      style: { value: style },
      mapped: { value: !!atlas },
      atlas: { value: atlas ?? fallbackAtlas },
      tint: tint(planet.color),
      atmosphere: tint(planet.atmosphere ?? '#f6c985'),
      sea: tint(PALETTE.earthSea),
      grass: tint(PALETTE.earthGrass),
      sand: tint(PALETTE.earthSand),
      rock: tint(PALETTE.marsRock),
      ice: tint(PALETTE.ice),
      night: tint(PALETTE.night),
      accent: tint(PALETTE.accent),
      sunlight: { value: new THREE.Vector3(1, 0, 0) },
      eye: { value: new THREE.Vector3(0, 0, 3) },
      approach: { value: 0 },
      approachSun: { value: new THREE.Vector3(1, 0, 0) },
      regionalMap: { value: fallbackAtlas },
      regionCenter: { value: new THREE.Vector3() },
      regionEast: { value: new THREE.Vector3() },
      regionNorth: { value: new THREE.Vector3() },
      regionScale: { value: 0 },
      sites: { value: [sites[0]?.normal ?? new THREE.Vector3(), sites[1]?.normal ?? new THREE.Vector3()] },
      siteSizes: { value: [0, 0] },
      clock: { value: 0 },
      seed: { value: planet.seed ?? 0 },
      rimStrength: { value: style >= 5 ? (planet.style === 'haze' ? .68 : 0)
        : id === 'earth' ? .70 : id === 'mars' ? .30 : id === 'mercury' ? 0 : .35 },
    },
    vertexShader: globeVertex,
    fragmentShader: globeFragment,
    toneMapped: false,
  });
}

export function moonShape({ axes, radius, seed }) {
  const geometry = new THREE.IcosahedronGeometry(1, 3);
  const vertex = geometry.attributes.position;
  for (let i = 0; i < vertex.count; i++) {
    const x = vertex.getX(i), y = vertex.getY(i), z = vertex.getZ(i);
    const roughness = .95 + .04 * Math.sin(8 * x + 5 * y + seed) * Math.cos(6 * z - 3 * x)
      + .026 * Math.sin(13 * y + 7 * z);
    vertex.setXYZ(i, x * roughness * axes[0], y * roughness * axes[1], z * roughness * axes[2]);
  }
  geometry.computeBoundingBox();
  const bounds = geometry.boundingBox;
  geometry.scale(...axes.map((axis, i) => 2000 * axis / radius / (bounds.max.getComponent(i) - bounds.min.getComponent(i))));
  geometry.computeVertexNormals();
  return geometry;
}

// Cassini radii for the main C, B and A rings, including the division.
// https://pds-rings.seti.org/saturn/saturn_rings_table.html
export const RINGS_OUTER_RADIUS = 136770000;

export function saturnRings(radius, sun) {
  const geometry = new THREE.RingGeometry(74491000 / radius, RINGS_OUTER_RADIUS / radius, 128)
    .rotateX(-Math.PI / 2);
  return new THREE.Mesh(geometry, new THREE.ShaderMaterial({
    uniforms: { sunlight: sun, sand: tint('#cdb795'), ice: tint('#e1d2b6'), radiusKm: { value: radius / 1000 } },
    vertexShader: /* glsl */`
      varying vec3 point;
      void main() {
        point = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
      }
    `,
    fragmentShader: /* glsl */`
      uniform vec3 sunlight, sand, ice;
      uniform float radiusKm;
      varying vec3 point;
      void main() {
        float radius = length(point);
        float km = radius*radiusKm;
        float bands = .5+.5*sin(radius*113.+.65*sin(radius*253.));
        float division = smoothstep(117470.,117590.,km)*(1.-smoothstep(121990.,122110.,km));
        float behind = dot(point,sunlight);
        float shadow = behind < 0. ? 1.-smoothstep(.97,1.03,length(point-sunlight*behind)) : 0.;
        float alpha = (.32+.37*smoothstep(91600.,92400.,km)+.15*bands)*(1.-division*.94);
        vec3 color = mix(sand,ice,bands) * mix(.64,1.,abs(sunlight.y)) * (1.-shadow*.87);
        gl_FragColor = vec4(color,alpha);
        #include <colorspace_fragment>
      }
    `,
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
  }));
}

export function starField(pixelRatio) {
  const positions = [], strengths = [], sizes = [];
  let seed = 741731;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const bandAxis = new THREE.Vector3(.41, .27, .87).normalize();
  const tangent = new THREE.Vector3(0, 1, 0).cross(bandAxis).normalize();
  const bitangent = bandAxis.clone().cross(tangent);
  const point = new THREE.Vector3();
  for (let i = 0; i < 4800; i++) {
    const az = random() * Math.PI * 2;
    const y = i < 3300 ? random() * 2 - 1 : (random() + random() - 1) * .34;
    const r = Math.sqrt(1 - y * y);
    if (i < 3300) point.set(Math.cos(az) * r, y, Math.sin(az) * r);
    else point.copy(tangent).multiplyScalar(Math.cos(az) * r)
      .addScaledVector(bitangent, Math.sin(az) * r).addScaledVector(bandAxis, y);
    positions.push(...point);
    const bright = random() ** 5;
    strengths.push((i < 3300 ? .19 : .11) + bright * .52);
    sizes.push(1.05 + bright * 1.9);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('strength', new THREE.Float32BufferAttribute(strengths, 1));
  geometry.setAttribute('size', new THREE.Float32BufferAttribute(sizes, 1));
  const material = new THREE.ShaderMaterial({
    uniforms: { pixelRatio: { value: pixelRatio } },
    vertexShader: /* glsl */`
      uniform float pixelRatio;
      attribute float strength, size;
      varying float glow;
      void main() {
        glow = strength;
        vec4 clip = projectionMatrix * vec4(mat3(viewMatrix)*position,1.);
        gl_Position = vec4(clip.xy,clip.w,clip.w);
        gl_PointSize = size*pixelRatio;
      }
    `,
    fragmentShader: /* glsl */`
      varying float glow;
      void main() {
        float d = length(gl_PointCoord-.5)*2.;
        gl_FragColor = vec4(.54,.65,.83,glow*(1.-smoothstep(.02,1.,d)));
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    toneMapped: false,
  });
  const stars = new THREE.Points(geometry, material);
  stars.frustumCulled = false;
  stars.renderOrder = -100;
  return stars;
}

export function solarHalo() {
  const material = new THREE.ShaderMaterial({
    uniforms: { warm: tint('#ffbc80') },
    vertexShader: /* glsl */`
      varying vec2 disc;
      void main() {
        disc = position.xy*2.;
        vec4 center = modelViewMatrix*vec4(0.,0.,0.,1.);
        float width = length(modelMatrix[0].xyz);
        vec4 clip = projectionMatrix*(center+vec4(position.xy*width,0.,0.));
        // The plane shares one depth. Normalize before interpolating at AU scales.
        gl_Position = clip/clip.w;
      }
    `,
    fragmentShader: /* glsl */`
      varying vec2 disc;
      uniform vec3 warm;
      void main() {
        float d = length(disc);
        float glow = exp2(-d*d*19.)*(1.-smoothstep(.75,1.,d));
        gl_FragColor = vec4(warm,glow*.55);
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  const halo = new THREE.Mesh(new THREE.PlaneGeometry(), material);
  halo.frustumCulled = false;
  return halo;
}

// Sample the albedo under the approach, then apply the globe's painted palette.
function siteGlobeColor(material, normal) {
  const u = material.uniforms;
  const image = u.mapped.value ? u.atlas.value.image : null;
  const { smoothstep } = THREE.MathUtils;
  const band = (value, edge) => smoothstep(value, edge - .025, edge + .025);
  const color = u.tint.value.clone();
  if (image) {
    const x = Math.round((.5 + Math.atan2(-normal.z, normal.x) / (2 * Math.PI)) * image.width);
    const y = Math.round((.5 - Math.asin(normal.y) / Math.PI) * image.height);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 3;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(image, Math.max(0, Math.min(x - 1, image.width - 3)),
      Math.max(0, Math.min(y - 1, image.height - 3)), 3, 3, 0, 0, 3, 3);
    const pixels = context.getImageData(0, 0, 3, 3).data;
    const sample = new THREE.Color(), surface = new THREE.Color();
    color.setRGB(0, 0, 0);
    for (let i = 0; i < pixels.length; i += 4) {
      sample.setRGB(pixels[i] / 255, pixels[i + 1] / 255, pixels[i + 2] / 255, THREE.SRGBColorSpace);
      const { r, g, b } = sample;
      if (u.style.value === 1) {
        const value = Math.max(r, g, b);
        const water = (1 - smoothstep(g - b, .005, .018)) * (1 - smoothstep(value, .032, .102));
        const desert = smoothstep(r - .55 * g, .025, .20);
        const snow = smoothstep(b, .48, .82) * smoothstep(b / Math.max(value, .001), .06, .21);
        const terrain = .70 + .18 * band(value, .075) + .16 * band(value, .20) + .11 * band(value, .36);
        surface.copy(u.grass.value).lerp(u.sand.value, desert).multiplyScalar(terrain)
          .lerp(sample.copy(u.sea.value).multiplyScalar(.83 + .30 * smoothstep(value, .004, .065)), water)
          .lerp(u.ice.value, snow);
      } else {
        const dust = .13 + .23 * band(r, .13) + .23 * band(r, .24) + .19 * band(r, .36)
          + .17 * smoothstep(r, .13, .43);
        const frost = smoothstep(b, .25, .63) * smoothstep(Math.abs(normal.y), .80, .91);
        surface.copy(u.rock.value).lerp(u.tint.value, dust).lerp(u.ice.value, frost * .82);
      }
      color.add(surface);
    }
    color.multiplyScalar(1 / 9);
  }
  const facing = normal.dot(u.approach.value ? u.approachSun.value : u.sunlight.value);
  const light = .76 + .105 * band(facing, .18) + .11 * band(facing, .44) + .09 * band(facing, .73);
  const iceLight = Math.max(0, color.b - color.r * .55);
  const shade = u.style.value === 2
    ? new THREE.Color().setRGB(.024 + .089 * color.r + .26 * iceLight, .034 + .127 * color.r + .30 * iceLight, .086 + .211 * color.r + .35 * iceLight)
    : color.clone().multiply(new THREE.Color().setRGB(.16, .19, .26)).add(u.night.value.clone().multiplyScalar(.33));
  return shade.lerp(color.multiplyScalar(light), smoothstep(facing, -.045, .05));
}

export function siteGlobeColors(material, normal, radius, site) {
  const point = normal.clone();
  if (site === 'starbase') {
    const east = new THREE.Vector3(normal.z, 0, -normal.x).normalize();
    const sample = (meters) => siteGlobeColor(material, point.copy(normal).addScaledVector(east, meters / radius).normalize());
    return { color: sample(-35000), waterColor: sample(60000) };
  }
  const center = siteGlobeColor(material, normal);
  if (site !== 'korolev') return { color: center };
  // Sample the equatorward side separately, outside the crater's 41 km radius.
  point.y -= 55000 / (radius * Math.sqrt(1 - normal.y ** 2));
  return { color: siteGlobeColor(material, point.normalize()), iceColor: center };
}
