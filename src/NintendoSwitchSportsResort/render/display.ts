export const courseDisplay = `
const mat3 to2020=mat3(.627404,.069097,.0163916, .329282,.919540,.0880132, .0433136,.0113612,.895595);
const mat3 to709=mat3(1.660491,-.124550,-.018151, -.587641,1.132900,-.100579, -.072850,-.008349,1.118730);
const mat3 toLms=mat3(.412,.1667,.0241, .5239,.7204,.0755, .0641,.1129,.9004);
const mat3 fromLms=mat3(3.4366,-.7909,-.0258, -2.5067,1.9836,-.099, .0698,-.1924,1.1248);
vec3 pq(vec3 nits){
  vec3 p=pow(max(nits,vec3(0.))*.0001,vec3(.1593017578125));
  return pow((.8359375+18.8515625*p)/(1.+18.6875*p),vec3(78.84375));
}
vec3 inversePq(vec3 code){
  vec3 p=pow(max(code,vec3(0.)),vec3(1./78.84375));
  return 10000.*pow(max(vec3(0.),p-.8359375)/(18.8515625-18.6875*p),vec3(1./.1593017578125));
}
vec3 toDisplay(vec3 light){
  vec3 x=max(to2020*light,vec3(0.));
  vec3 hdr=39.40886688*(1.5225*x)*(24.0555*x+2.12)/((1.5225*x)*(1.827*x+5.92)+1.9);
  float y=dot(hdr,vec3(.2627002,.6779981,.0593017));
  const float gain=.83802,knee=58.5/gain,k3=.74204,k2=58.5*(1.-k3);
  vec3 mapped=hdr*gain;
  if(y>knee){
    float sdr=58.5+k2*log((y/knee-k3)/(1.-k3));
    vec3 inputPq=pq(toLms*mapped),outputPq=pq(toLms*(hdr*(sdr/y)));
    float before=.5*(inputPq.x+inputPq.y),after=.5*(outputPq.x+outputPq.y);
    float chroma=min(before/after,after/before);
    vec2 ctCp=chroma*vec2(dot(inputPq,vec3(1.6137,-3.3234,1.7097)),dot(inputPq,vec3(4.3781,-4.2455,-.1325)));
    vec3 lms=after+vec3(.0086*ctCp.x+.111*ctCp.y,-.0086*ctCp.x-.111*ctCp.y,.56*ctCp.x-.3206*ctCp.y);
    mapped=fromLms*inversePq(lms);
  }
  return max(vec3(0.),to709*(mapped*.01));
}`;
