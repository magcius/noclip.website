#include <Common.hh>

#include "game/kart/KartObject.hh"
#include "game/kart/KartObjectManager.hh"
#include "game/system/KPadController.hh"
#include "game/system/KPadDirector.hh"
#include "game/system/RaceConfig.hh"
#include "host/SceneCreatorDynamic.hh"

#include <egg/core/ExpHeap.hh>
#include <egg/core/SceneManager.hh>

#include <cstdlib>

using namespace Kinoko;

namespace {

void *s_memorySpace = nullptr;
EGG::Heap *s_rootHeap = nullptr;
EGG::SceneManager *s_sceneManager = nullptr;
s32 s_course = 0;
s32 s_character = static_cast<s32>(Character::Mario);
s32 s_vehicle = static_cast<s32>(Vehicle::Standard_Kart_M);

void InitRaceConfig(System::RaceConfig *config, void *) {
    auto &scenario = config->raceScenario();
    scenario.course = static_cast<Course>(s_course);
    auto &player = scenario.players[0];
    player.character = static_cast<Character>(s_character);
    player.vehicle = static_cast<Vehicle>(s_vehicle);
    player.type = System::RaceConfig::Player::Type::Local;
    player.driftIsAuto = false;
}

bool CopyKartPose(float *outPose) {
    if (!outPose)
        return false;

    auto *manager = Kart::KartObjectManager::Instance();
    if (!manager)
        return false;
    auto *kart = manager->object(0);
    if (!kart)
        return false;

    const auto &pos = kart->pos();
    const auto &rot = kart->fullRot();
    outPose[0] = pos.x;
    outPose[1] = pos.y;
    outPose[2] = pos.z;
    outPose[3] = rot.v.x;
    outPose[4] = rot.v.y;
    outPose[5] = rot.v.z;
    outPose[6] = rot.w;
    return true;
}

} // namespace

extern "C" {

int kinoko_init(int course, int character, int vehicle) {
    if (s_sceneManager)
        return 1;

    if (course < 0 || (course > static_cast<int>(Course::N64_Skyscraper) && course != static_cast<int>(Course::Galaxy_Colosseum)))
        return 2;
    if (character < 0 || character >= static_cast<int>(Character::Max))
        return 3;
    if (vehicle < 0 || vehicle >= static_cast<int>(Vehicle::Max))
        return 4;

    s_course = course;
    s_character = character;
    s_vehicle = vehicle;

    s_memorySpace = std::malloc(MEMORY_SPACE_SIZE);
    if (!s_memorySpace)
        return 5;

    s_rootHeap = EGG::ExpHeap::create(s_memorySpace, MEMORY_SPACE_SIZE, DEFAULT_OPT);
    if (!s_rootHeap)
        return 6;
    s_rootHeap->setName("EGGRoot");
    s_rootHeap->becomeCurrentHeap();
    EGG::SceneManager::SetRootHeap(s_rootHeap);

    System::RaceConfig::RegisterInitCallback(InitRaceConfig, nullptr);
    auto *sceneCreator = EGG::egg_new<Host::SceneCreatorDynamic>();
    s_sceneManager = EGG::egg_new<EGG::SceneManager>(sceneCreator);
    s_sceneManager->changeScene(0);

    // SceneCreatorDynamic may need more than one calc() pass to finish creating
    // the race scene and its kart objects. Do not report a false initialization
    // failure just because the kart manager is not available on the first pass.
    float initialPose[7];
    for (int frame = 0; frame < 120; ++frame) {
        s_sceneManager->calc();
        if (CopyKartPose(initialPose))
            return 0;
    }

    return 7;
}

int kinoko_step(unsigned int buttons, float stickX, float stickY, int trick, float *outPose) {
    if (!s_sceneManager || !outPose)
        return 1;
    if (trick < 0 || trick > 4)
        return 2;

    auto *director = System::KPadDirector::Instance();
    if (!director || !director->hostController())
        return 3;
    if (!director->hostController()->setInputs(
                static_cast<u16>(buttons), stickX, stickY,
                static_cast<System::Trick>(trick)))
        return 4;

    s_sceneManager->calc();
    return CopyKartPose(outPose) ? 0 : 5;
}

int kinoko_get_pose(float *outPose) {
    return CopyKartPose(outPose) ? 0 : 1;
}

}
